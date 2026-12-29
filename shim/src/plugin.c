#include "../sdk/samp_abi.h"
#include "result.h"
#include "stmt.h"
#include "wire.h"

#include <ctype.h>
#include <stdlib.h>
#include <string.h>

static logprintf_t g_logprintf = NULL;
static void **g_amx_funcs = NULL;
static PgIpcClient *g_ipc = NULL;

#define MAX_AMX_INSTANCES 64
typedef struct {
    uint32_t id;
    AMX *amx;
} AmxSlot;

static AmxSlot g_amx_slots[MAX_AMX_INSTANCES];
static uint32_t g_next_amx_id = 1;

static inline amx_Exec_t fn_Exec(void) { return (amx_Exec_t)g_amx_funcs[PLUGIN_AMX_EXPORT_Exec]; }
static inline amx_FindPublic_t fn_FindPublic(void) { return (amx_FindPublic_t)g_amx_funcs[PLUGIN_AMX_EXPORT_FindPublic]; }
static inline amx_GetAddr_t fn_GetAddr(void) { return (amx_GetAddr_t)g_amx_funcs[PLUGIN_AMX_EXPORT_GetAddr]; }
static inline amx_GetString_t fn_GetString(void) { return (amx_GetString_t)g_amx_funcs[PLUGIN_AMX_EXPORT_GetString]; }
static inline amx_Push_t fn_Push(void) { return (amx_Push_t)g_amx_funcs[PLUGIN_AMX_EXPORT_Push]; }
static inline amx_PushString_t fn_PushString(void) { return (amx_PushString_t)g_amx_funcs[PLUGIN_AMX_EXPORT_PushString]; }
static inline amx_Register_t fn_Register(void) { return (amx_Register_t)g_amx_funcs[PLUGIN_AMX_EXPORT_Register]; }
static inline amx_Release_t fn_Release(void) { return (amx_Release_t)g_amx_funcs[PLUGIN_AMX_EXPORT_Release]; }
static inline amx_SetString_t fn_SetString(void) { return (amx_SetString_t)g_amx_funcs[PLUGIN_AMX_EXPORT_SetString]; }
static inline amx_StrLen_t fn_StrLen(void) { return (amx_StrLen_t)g_amx_funcs[PLUGIN_AMX_EXPORT_StrLen]; }

static uint32_t find_amx_id(AMX *amx) {
    for (int i = 0; i < MAX_AMX_INSTANCES; i += 1) {
        if (g_amx_slots[i].amx == amx) return g_amx_slots[i].id;
    }
    return 0;
}

static AMX *find_amx_by_id(uint32_t id) {
    if (id == 0) return NULL;
    for (int i = 0; i < MAX_AMX_INSTANCES; i += 1) {
        if (g_amx_slots[i].id == id) return g_amx_slots[i].amx;
    }
    return NULL;
}

static char *amx_read_string(AMX *amx, cell param_addr) {
    cell *phys = NULL;
    if (fn_GetAddr()(amx, param_addr, &phys) != AMX_ERR_NONE || !phys) return NULL;
    int len = 0;
    if (fn_StrLen()(phys, &len) != AMX_ERR_NONE || len < 0) return NULL;
    char *buf = (char *)malloc((size_t)len + 1);
    if (!buf) return NULL;
    if (len > 0) {
        fn_GetString()(buf, phys, 0, (size_t)len + 1);
    } else {
        buf[0] = '\0';
    }
    return buf;
}

static bool amx_write_string(AMX *amx, cell dest_addr, const char *str, cell max_len) {
    if (max_len <= 0) return false;
    cell *phys = NULL;
    if (fn_GetAddr()(amx, dest_addr, &phys) != AMX_ERR_NONE || !phys) return false;
    fn_SetString()(phys, str ? str : "", 0, 0, (size_t)max_len);
    return true;
}

static bool amx_write_cell_ref(AMX *amx, cell ref_addr, cell val) {
    cell *phys = NULL;
    if (fn_GetAddr()(amx, ref_addr, &phys) != AMX_ERR_NONE || !phys) return false;
    *phys = val;
    return true;
}

static cell amx_read_cell_ref(AMX *amx, cell ref_addr) {
    cell *phys = NULL;
    if (fn_GetAddr()(amx, ref_addr, &phys) != AMX_ERR_NONE || !phys) return 0;
    return *phys;
}

static bool write_callback_args(AMX *amx, cell *params, int first_arg_idx, const char *fmt, WireWriter *w) {
    int total_params = (int)(params[0] / (cell)sizeof(cell));
    uint16_t count = 0;
    const char *p = fmt ? fmt : "";
    for (const char *c = p; *c; c += 1) {
        if (*c == 'd' || *c == 'i' || *c == 'f' || *c == 's') count += 1;
    }
    if (!wire_write_u16(w, count)) return false;

    int param_idx = first_arg_idx;
    for (const char *c = p; *c; c += 1) {
        if (*c != 'd' && *c != 'i' && *c != 'f' && *c != 's') continue;
        if (param_idx > total_params) {
            wire_write_u8(w, ARG_INT);
            wire_write_i32(w, 0);
            continue;
        }
        if (*c == 's') {
            char *s = amx_read_string(amx, params[param_idx]);
            wire_write_u8(w, ARG_STRING);
            wire_write_str(w, s ? s : "");
            free(s);
        } else if (*c == 'f') {
            cell raw = amx_read_cell_ref(amx, params[param_idx]);
            wire_write_u8(w, ARG_FLOAT);
            wire_write_f32(w, cell_to_float(raw));
        } else {
            cell raw = amx_read_cell_ref(amx, params[param_idx]);
            wire_write_u8(w, ARG_INT);
            wire_write_i32(w, raw);
        }
        param_idx += 1;
    }
    return true;
}

static bool rpc_int(uint8_t opcode, const WireWriter *body, int32_t *out_val, bool *out_ok) {
    WireFrame resp;
    if (!ipc_rpc(g_ipc, opcode, body, &resp)) return false;
    WireReader r;
    wire_reader_init(&r, resp.payload, resp.len);
    uint8_t res_op = wire_read_u8(&r);
    (void)wire_read_u32(&r);
    if (res_op != OP_RES_INT) {
        free(resp.payload);
        return false;
    }
    uint8_t ok = wire_read_u8(&r);
    int32_t val = wire_read_i32(&r);
    free(resp.payload);
    if (r.err) return false;
    if (out_ok) *out_ok = (ok != 0);
    if (out_val) *out_val = val;
    return true;
}

static bool rpc_string(uint8_t opcode, const WireWriter *body, char **out_str, bool *out_ok) {
    WireFrame resp;
    if (!ipc_rpc(g_ipc, opcode, body, &resp)) return false;
    WireReader r;
    wire_reader_init(&r, resp.payload, resp.len);
    uint8_t res_op = wire_read_u8(&r);
    (void)wire_read_u32(&r);
    if (res_op != OP_RES_STRING) {
        free(resp.payload);
        return false;
    }
    uint8_t ok = wire_read_u8(&r);
    char *s = wire_read_str_dup(&r);
    free(resp.payload);
    if (r.err) {
        free(s);
        return false;
    }
    if (out_ok) *out_ok = (ok != 0);
    if (out_str) {
        *out_str = s;
    } else {
        free(s);
    }
    return true;
}

static uint32_t rpc_result_sync(uint8_t opcode, const WireWriter *body) {
    WireFrame resp;
    if (!ipc_rpc(g_ipc, opcode, body, &resp)) return 0;
    WireReader r;
    wire_reader_init(&r, resp.payload, resp.len);
    uint8_t res_op = wire_read_u8(&r);
    (void)wire_read_u32(&r);
    uint32_t res_id = 0;
    if (res_op == OP_RES_RESULT) {
        res_id = result_decode_and_store(&r, true);
    }
    free(resp.payload);
    return res_id;
}

/* ==================== Connection & Options Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_init_options(AMX *amx, cell *params) {
    (void)amx; (void)params;
    int32_t val = 0;
    return rpc_int(OP_INIT_OPTIONS, NULL, &val, NULL) ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_set_option(AMX *amx, cell *params) {
    uint32_t opt_id = (uint32_t)params[1];
    uint32_t opt_type = (uint32_t)params[2];
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, opt_id);
    wire_write_u32(&w, opt_type);
    if (opt_type == 3 || opt_type == 7) {
        char *s = amx_read_string(amx, params[3]);
        wire_write_u8(&w, 2);
        wire_write_str(&w, s ? s : "");
        free(s);
    } else {
        cell v = amx_read_cell_ref(amx, params[3]);
        wire_write_u8(&w, 1);
        wire_write_i32(&w, v);
    }
    int32_t val = 0;
    bool ok = rpc_int(OP_SET_OPTION, &w, &val, NULL);
    wire_writer_free(&w);
    return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_connect(AMX *amx, cell *params) {
    char *host = amx_read_string(amx, params[1]);
    char *user = amx_read_string(amx, params[2]);
    char *pass = amx_read_string(amx, params[3]);
    char *db = amx_read_string(amx, params[4]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_str(&w, host);
    wire_write_str(&w, user);
    wire_write_str(&w, pass);
    wire_write_str(&w, db);
    wire_write_u32(&w, (uint32_t)params[5]);
    free(host); free(user); free(pass); free(db);
    int32_t handle = 0;
    bool ok = rpc_int(OP_CONNECT, &w, &handle, NULL);
    wire_writer_free(&w);
    return ok ? handle : 0;
}

static cell AMX_NATIVE_CALL n_pg_connect_uri(AMX *amx, cell *params) {
    char *uri = amx_read_string(amx, params[1]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_str(&w, uri);
    wire_write_u32(&w, (uint32_t)params[2]);
    free(uri);
    int32_t handle = 0;
    bool ok = rpc_int(OP_CONNECT_URI, &w, &handle, NULL);
    wire_writer_free(&w);
    return ok ? handle : 0;
}

static cell AMX_NATIVE_CALL n_pg_connect_file(AMX *amx, cell *params) {
    char *file = amx_read_string(amx, params[1]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_str(&w, file);
    free(file);
    int32_t handle = 0;
    bool ok = rpc_int(OP_CONNECT_FILE, &w, &handle, NULL);
    wire_writer_free(&w);
    return ok ? handle : 0;
}

static cell AMX_NATIVE_CALL n_pg_close(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_CLOSE, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_pending_queries(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_UNPROCESSED_QUERIES, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_errno(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_ERRNO, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell handle_string_info_op(AMX *amx, cell *params, uint8_t op) {
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[3]);
    char *str = NULL; bool ok = rpc_string(op, &w, &str, NULL);
    wire_writer_free(&w);
    if (!ok) return 0;
    amx_write_string(amx, params[1], str, params[2]);
    cell len = (cell)(str ? strlen(str) : 0);
    free(str);
    return len;
}

static cell AMX_NATIVE_CALL n_pg_error(AMX *amx, cell *params) { return handle_string_info_op(amx, params, OP_ERROR); }
static cell AMX_NATIVE_CALL n_pg_sqlstate(AMX *amx, cell *params) { return handle_string_info_op(amx, params, OP_SQLSTATE); }
static cell AMX_NATIVE_CALL n_pg_stat(AMX *amx, cell *params) { return handle_string_info_op(amx, params, OP_STAT); }

/* ==================== Zero-IPC Statement Builder Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_stmt(AMX *amx, cell *params) {
    uint32_t handle_id = (uint32_t)params[1];
    char *sql = amx_read_string(amx, params[2]);
    uint32_t id = stmt_create(handle_id, sql ? sql : "");
    free(sql);
    return (cell)id;
}

static cell AMX_NATIVE_CALL n_pg_bind_int(AMX *amx, cell *params) {
    (void)amx;
    return stmt_bind_int((uint32_t)params[1], params[2]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_bind_float(AMX *amx, cell *params) {
    (void)amx;
    return stmt_bind_float((uint32_t)params[1], cell_to_float(params[2])) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_bind_bool(AMX *amx, cell *params) {
    (void)amx;
    return stmt_bind_bool((uint32_t)params[1], params[2] != 0) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_bind_str(AMX *amx, cell *params) {
    char *val = amx_read_string(amx, params[2]);
    bool ok = stmt_bind_str((uint32_t)params[1], val ? val : "");
    free(val);
    return ok ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_bind_null(AMX *amx, cell *params) {
    (void)amx;
    return stmt_bind_null((uint32_t)params[1]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_stmt_free(AMX *amx, cell *params) {
    (void)amx;
    return stmt_free((uint32_t)params[1]) ? 1 : 0;
}

/* ==================== Execution Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_exec(AMX *amx, cell *params) {
    uint32_t stmt_id = (uint32_t)params[1];
    char *cb = amx_read_string(amx, params[2]);
    char *fmt = amx_read_string(amx, params[3]);

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    uint32_t handle_id = 0;
    if (!stmt_write_and_consume(stmt_id, &stmt_part, &handle_id)) {
        wire_writer_free(&stmt_part);
        free(cb); free(fmt);
        return 0;
    }

    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, handle_id);
    wire_write_u32(&w, find_amx_id(amx));
    /* Append sql + params bytes verbatim */
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&w, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    wire_write_str(&w, cb);
    write_callback_args(amx, params, 4, fmt, &w);
    free(cb); free(fmt);

    int32_t res = 0;
    bool ok = rpc_int(OP_EXEC, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_exec_ordered(AMX *amx, cell *params) {
    uint32_t stmt_id = (uint32_t)params[1];
    char *queue_key = amx_read_string(amx, params[2]);
    char *cb = amx_read_string(amx, params[3]);
    char *fmt = amx_read_string(amx, params[4]);

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    uint32_t handle_id = 0;
    if (!stmt_write_and_consume(stmt_id, &stmt_part, &handle_id)) {
        wire_writer_free(&stmt_part);
        free(queue_key); free(cb); free(fmt);
        return 0;
    }

    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, handle_id);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, queue_key);
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&w, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    wire_write_str(&w, cb);
    write_callback_args(amx, params, 5, fmt, &w);
    free(queue_key); free(cb); free(fmt);

    int32_t res = 0;
    bool ok = rpc_int(OP_EXEC_ORDERED, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_exec_sync(AMX *amx, cell *params) {
    (void)amx;
    uint32_t stmt_id = (uint32_t)params[1];

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    uint32_t handle_id = 0;
    if (!stmt_write_and_consume(stmt_id, &stmt_part, &handle_id)) {
        wire_writer_free(&stmt_part);
        return 0;
    }

    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, handle_id);
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&w, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    uint32_t res_id = rpc_result_sync(OP_EXEC_SYNC, &w);
    wire_writer_free(&w);
    return (cell)res_id;
}

static cell AMX_NATIVE_CALL n_pg_exec_raw(AMX *amx, cell *params) {
    char *sql = amx_read_string(amx, params[2]);
    char *cb = amx_read_string(amx, params[3]);
    char *fmt = amx_read_string(amx, params[4]);

    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, sql);
    wire_write_u16(&w, 0); /* 0 params */
    wire_write_str(&w, cb);
    write_callback_args(amx, params, 5, fmt, &w);
    free(sql); free(cb); free(fmt);

    int32_t res = 0;
    bool ok = rpc_int(OP_EXEC, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_exec_raw_sync(AMX *amx, cell *params) {
    char *sql = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, sql);
    wire_write_u16(&w, 0);
    free(sql);
    uint32_t res_id = rpc_result_sync(OP_EXEC_SYNC, &w);
    wire_writer_free(&w);
    return (cell)res_id;
}

/* ==================== Zero-IPC Result Reader Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_rows(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    return rs ? (cell)rs->row_count : 0;
}

static cell AMX_NATIVE_CALL n_pg_cols(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    return rs ? (cell)rs->field_count : 0;
}

static cell AMX_NATIVE_CALL n_pg_results(AMX *amx, cell *params) {
    (void)amx;
    PgResult *res = result_get((uint32_t)params[1]);
    return res ? (cell)res->set_count : 0;
}

static cell AMX_NATIVE_CALL n_pg_select_result(AMX *amx, cell *params) {
    (void)amx;
    PgResult *res = result_get((uint32_t)params[1]);
    uint32_t idx = (uint32_t)params[2];
    if (!res || idx >= res->set_count) return 0;
    res->active_set = (uint16_t)idx;
    return 1;
}

static cell AMX_NATIVE_CALL n_pg_affected(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    return rs ? (cell)rs->affected_rows : 0;
}

static cell AMX_NATIVE_CALL n_pg_insert_id(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    return rs ? (cell)rs->insert_id : 0;
}

static cell AMX_NATIVE_CALL n_pg_exec_time_us(AMX *amx, cell *params) {
    (void)amx;
    PgResult *res = result_get((uint32_t)params[1]);
    return res ? (cell)res->exec_time_us : 0;
}

static cell AMX_NATIVE_CALL n_pg_query_str(AMX *amx, cell *params) {
    PgResult *res = result_get((uint32_t)params[1]);
    if (!res) return 0;
    return amx_write_string(amx, params[2], res->query ? res->query : "", params[3]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_col_name(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    uint32_t col = (uint32_t)params[2];
    if (!rs || col >= rs->field_count) return 0;
    return amx_write_string(amx, params[3], rs->fields[col].name, params[4]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_col_type(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    uint32_t col = (uint32_t)params[2];
    if (!rs || col >= rs->field_count) return -1;
    return (cell)rs->fields[col].field_type;
}

static cell AMX_NATIVE_CALL n_pg_is_null(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    char *col = amx_read_string(amx, params[3]);
    int32_t col_idx = result_find_col(rs, col);
    free(col);
    return result_is_null(rs, (uint32_t)params[2], col_idx) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_is_null_idx(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    return result_is_null(rs, (uint32_t)params[2], params[3]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_int(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    char *col = amx_read_string(amx, params[3]);
    int32_t col_idx = result_find_col(rs, col);
    free(col);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], col_idx, &found);
    return (cell)result_parse_int(found ? raw : NULL, params[4]);
}

static cell AMX_NATIVE_CALL n_pg_int_idx(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], params[3], &found);
    return (cell)result_parse_int(found ? raw : NULL, params[4]);
}

static cell AMX_NATIVE_CALL n_pg_float(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    char *col = amx_read_string(amx, params[3]);
    int32_t col_idx = result_find_col(rs, col);
    free(col);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], col_idx, &found);
    return float_to_cell(result_parse_float(found ? raw : NULL, cell_to_float(params[4])));
}

static cell AMX_NATIVE_CALL n_pg_float_idx(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], params[3], &found);
    return float_to_cell(result_parse_float(found ? raw : NULL, cell_to_float(params[4])));
}

static cell AMX_NATIVE_CALL n_pg_bool(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    char *col = amx_read_string(amx, params[3]);
    int32_t col_idx = result_find_col(rs, col);
    free(col);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], col_idx, &found);
    return result_parse_bool(found ? raw : NULL, params[4] != 0) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_bool_idx(AMX *amx, cell *params) {
    (void)amx;
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], params[3], &found);
    return result_parse_bool(found ? raw : NULL, params[4] != 0) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_str(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    char *col = amx_read_string(amx, params[3]);
    int32_t col_idx = result_find_col(rs, col);
    free(col);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], col_idx, &found);
    if (!found || raw == NULL) {
        char *fb = amx_read_string(amx, params[6]);
        amx_write_string(amx, params[4], fb ? fb : "", params[5]);
        free(fb);
        return 0;
    }
    amx_write_string(amx, params[4], raw, params[5]);
    return 1;
}

static cell AMX_NATIVE_CALL n_pg_str_idx(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    bool found = false;
    const char *raw = result_cell_raw(rs, (uint32_t)params[2], params[3], &found);
    if (!found || raw == NULL) {
        char *fb = amx_read_string(amx, params[6]);
        amx_write_string(amx, params[4], fb ? fb : "", params[5]);
        free(fb);
        return 0;
    }
    amx_write_string(amx, params[4], raw, params[5]);
    return 1;
}

/* Writes one cell from `rs[row][col]` into AMX vararg according to type char ('d'/'i'/'f'/'b'/'s'). */
static bool scan_write_one(
    AMX *amx,
    const PgResultSet *rs,
    uint32_t row,
    int32_t col,
    char type_ch,
    cell str_max_len,
    cell dest_addr
) {
    bool found = false;
    const char *raw = result_cell_raw(rs, row, col, &found);
    if (!found) return false;

    if (type_ch == 'd' || type_ch == 'i') {
        return amx_write_cell_ref(amx, dest_addr, result_parse_int(raw, 0));
    }
    if (type_ch == 'f') {
        return amx_write_cell_ref(amx, dest_addr, float_to_cell(result_parse_float(raw, 0.0f)));
    }
    if (type_ch == 'b') {
        return amx_write_cell_ref(amx, dest_addr, result_parse_bool(raw, false) ? 1 : 0);
    }
    if (type_ch == 's') {
        return amx_write_string(amx, dest_addr, raw ? raw : "", str_max_len > 0 ? str_max_len : 128);
    }
    return false;
}

/* pg_scan(PgResult:res, row, const spec[], {Float, bool, _}:...) -> count scanned */
static cell AMX_NATIVE_CALL n_pg_scan(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    uint32_t row = (uint32_t)params[2];
    if (!rs || row >= rs->row_count) return 0;

    char *spec = amx_read_string(amx, params[3]);
    if (!spec) return 0;

    int total_params = (int)(params[0] / (cell)sizeof(cell));
    int param_idx = 4;
    int32_t col_idx = 0;
    cell scanned = 0;

    const char *p = spec;
    while (*p) {
        while (*p && (isspace((unsigned char)*p) || *p == ',')) p += 1;
        if (!*p) break;

        char ch = *p++;
        if (ch == '_' || ch == '-') {
            col_idx += 1;
            continue;
        }

        cell str_len = 0;
        if (ch == 's' && *p == '[') {
            p += 1;
            char *end = NULL;
            str_len = (cell)strtol(p, &end, 10);
            if (end && *end == ']') p = end + 1;
        }

        if (param_idx > total_params) break;
        if (scan_write_one(amx, rs, row, col_idx, ch, str_len, params[param_idx])) {
            scanned += 1;
        }
        param_idx += 1;
        col_idx += 1;
    }

    free(spec);
    return scanned;
}

/* pg_scan_cols(PgResult:res, row, const spec[], {Float, bool, _}:...) -> count scanned
 * spec example: "id:d, cash:d, health:f, name:s[24], vip:b"
 */
static cell AMX_NATIVE_CALL n_pg_scan_cols(AMX *amx, cell *params) {
    const PgResultSet *rs = result_active_set((uint32_t)params[1]);
    uint32_t row = (uint32_t)params[2];
    if (!rs || row >= rs->row_count) return 0;

    char *spec = amx_read_string(amx, params[3]);
    if (!spec) return 0;

    int total_params = (int)(params[0] / (cell)sizeof(cell));
    int param_idx = 4;
    cell scanned = 0;

    const char *p = spec;
    while (*p && param_idx <= total_params) {
        while (*p && (isspace((unsigned char)*p) || *p == ',')) p += 1;
        if (!*p) break;

        const char *name_start = p;
        while (*p && *p != ':' && *p != ',' && !isspace((unsigned char)*p)) p += 1;
        size_t name_len = (size_t)(p - name_start);

        while (*p && isspace((unsigned char)*p)) p += 1;
        if (*p != ':') break;
        p += 1;
        while (*p && isspace((unsigned char)*p)) p += 1;

        char type_ch = *p ? *p++ : '\0';
        cell str_len = 0;
        if (type_ch == 's' && *p == '[') {
            p += 1;
            char *end = NULL;
            str_len = (cell)strtol(p, &end, 10);
            if (end && *end == ']') p = end + 1;
        }

        if (name_len > 0 && name_len < 128) {
            char col_name[128];
            memcpy(col_name, name_start, name_len);
            col_name[name_len] = '\0';
            int32_t col_idx = result_find_col(rs, col_name);
            if (col_idx >= 0 && scan_write_one(amx, rs, row, col_idx, type_ch, str_len, params[param_idx])) {
                scanned += 1;
            }
        }
        param_idx += 1;
    }

    free(spec);
    return scanned;
}

static cell AMX_NATIVE_CALL n_pg_result_keep(AMX *amx, cell *params) {
    (void)amx;
    return result_keep((uint32_t)params[1]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_result_free(AMX *amx, cell *params) {
    (void)amx;
    return result_free((uint32_t)params[1]) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_result_is_valid(AMX *amx, cell *params) {
    (void)amx;
    return result_get((uint32_t)params[1]) != NULL ? 1 : 0;
}

/* ==================== Transaction & Batch Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_tx_begin(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    wire_write_u8(&w, params[3] ? 1 : 0);
    int32_t tx_id = 0;
    bool ok = rpc_int(OP_TX_BEGIN, &w, &tx_id, NULL);
    wire_writer_free(&w);
    return ok ? tx_id : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_exec(AMX *amx, cell *params) {
    uint32_t tx_id = (uint32_t)params[1];
    uint32_t stmt_id = (uint32_t)params[2];
    char *cb = amx_read_string(amx, params[3]);
    char *fmt = amx_read_string(amx, params[4]);

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    if (!stmt_write_and_consume(stmt_id, &stmt_part, NULL)) {
        wire_writer_free(&stmt_part);
        free(cb); free(fmt);
        return 0;
    }

    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, tx_id);
    wire_write_u32(&w, find_amx_id(amx));
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&w, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    wire_write_str(&w, cb);
    write_callback_args(amx, params, 5, fmt, &w);
    free(cb); free(fmt);

    int32_t res = 0;
    bool ok = rpc_int(OP_TX_EXEC, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_exec_sync(AMX *amx, cell *params) {
    (void)amx;
    uint32_t tx_id = (uint32_t)params[1];
    uint32_t stmt_id = (uint32_t)params[2];

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    if (!stmt_write_and_consume(stmt_id, &stmt_part, NULL)) {
        wire_writer_free(&stmt_part);
        return 0;
    }

    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, tx_id);
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&w, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    uint32_t res_id = rpc_result_sync(OP_TX_EXEC_SYNC, &w);
    wire_writer_free(&w);
    return (cell)res_id;
}

static cell AMX_NATIVE_CALL n_pg_tx_commit(AMX *amx, cell *params) {
    char *cb = amx_read_string(amx, params[2]);
    char *fmt = amx_read_string(amx, params[3]);
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, cb);
    write_callback_args(amx, params, 4, fmt, &w);
    free(cb); free(fmt);
    int32_t res = 0;
    bool ok = rpc_int(OP_TX_COMMIT, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_rollback(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t res = 0; bool ok = rpc_int(OP_TX_ROLLBACK, &w, &res, NULL);
    wire_writer_free(&w); return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_is_active(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t res = 0; bool ok = rpc_int(OP_TX_IS_ACTIVE, &w, &res, NULL);
    wire_writer_free(&w); return ok ? res : 0;
}

static cell tx_savepoint_helper(AMX *amx, cell *params, uint8_t op) {
    char *name = amx_read_string(amx, params[2]);
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, name);
    free(name);
    int32_t res = 0; bool ok = rpc_int(op, &w, &res, NULL);
    wire_writer_free(&w); return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_savepoint(AMX *amx, cell *params) { return tx_savepoint_helper(amx, params, OP_TX_SAVEPOINT); }
static cell AMX_NATIVE_CALL n_pg_tx_rollback_to(AMX *amx, cell *params) { return tx_savepoint_helper(amx, params, OP_TX_ROLLBACK_TO); }
static cell AMX_NATIVE_CALL n_pg_tx_release_savepoint(AMX *amx, cell *params) { return tx_savepoint_helper(amx, params, OP_TX_RELEASE_SAVEPOINT); }

static cell AMX_NATIVE_CALL n_pg_batch_create(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    wire_write_u8(&w, params[3] ? 1 : 0);
    wire_write_u32(&w, (uint32_t)params[4]);
    int32_t batch_id = 0;
    bool ok = rpc_int(OP_BATCH_CREATE, &w, &batch_id, NULL);
    wire_writer_free(&w);
    return ok ? batch_id : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_add(AMX *amx, cell *params) {
    (void)amx;
    uint32_t batch_id = (uint32_t)params[1];
    uint32_t stmt_id = (uint32_t)params[2];

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    if (!stmt_write_and_consume(stmt_id, &stmt_part, NULL)) {
        wire_writer_free(&stmt_part);
        return 0;
    }

    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, batch_id);
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&w, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    int32_t count = 0;
    bool ok = rpc_int(OP_BATCH_ADD, &w, &count, NULL);
    wire_writer_free(&w);
    return ok ? count : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_add_raw(AMX *amx, cell *params) {
    char *sql = amx_read_string(amx, params[2]);
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, sql);
    wire_write_u16(&w, 0);
    free(sql);
    int32_t count = 0;
    bool ok = rpc_int(OP_BATCH_ADD, &w, &count, NULL);
    wire_writer_free(&w);
    return ok ? count : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_exec(AMX *amx, cell *params) {
    char *cb = amx_read_string(amx, params[2]);
    char *fmt = amx_read_string(amx, params[3]);
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, cb);
    write_callback_args(amx, params, 4, fmt, &w);
    free(cb); free(fmt);
    int32_t res = 0;
    bool ok = rpc_int(OP_BATCH_EXEC, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_exec_sync(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    uint32_t res_id = rpc_result_sync(OP_BATCH_EXEC_SYNC, &w);
    wire_writer_free(&w);
    return (cell)res_id;
}

static cell AMX_NATIVE_CALL n_pg_batch_discard(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t res = 0; bool ok = rpc_int(OP_BATCH_DISCARD, &w, &res, NULL);
    wire_writer_free(&w); return ok ? res : 0;
}

/* ==================== Async Event Dispatch (ProcessTick) ==================== */

typedef struct {
    uint8_t tag;
    int32_t i32;
    float f32;
    char *str;
} DecodedArg;

static void dispatch_callback_event(WireReader *r) {
    uint32_t amx_id = wire_read_u32(r);
    char *cb_name = wire_read_str_dup(r);
    uint16_t arg_count = wire_read_u16(r);

    DecodedArg *args = arg_count > 0 ? (DecodedArg *)calloc(arg_count, sizeof(DecodedArg)) : NULL;
    for (uint16_t i = 0; i < arg_count; i += 1) {
        uint8_t tag = wire_read_u8(r);
        if (args) args[i].tag = tag;
        if (tag == ARG_INT) {
            int32_t v = wire_read_i32(r);
            if (args) args[i].i32 = v;
        } else if (tag == ARG_FLOAT) {
            float v = wire_read_f32(r);
            if (args) args[i].f32 = v;
        } else if (tag == ARG_STRING) {
            char *s = wire_read_str_dup(r);
            if (args) args[i].str = s; else free(s);
        }
    }

    uint32_t res_id = result_decode_and_store(r, false);

    AMX *amx = find_amx_by_id(amx_id);
    if (!r->err && res_id != 0 && amx && cb_name && cb_name[0]) {
        int pub_idx = -1;
        if (fn_FindPublic()(amx, cb_name, &pub_idx) == AMX_ERR_NONE) {
            cell first_heap_addr = -1;
            /* Push extra callback arguments right-to-left, then PgResult:res as arg #0 */
            for (int i = (int)arg_count - 1; i >= 0; i -= 1) {
                if (args[i].tag == ARG_STRING) {
                    cell addr = 0;
                    fn_PushString()(amx, &addr, NULL, args[i].str ? args[i].str : "", 0, 0);
                    if (first_heap_addr < 0) first_heap_addr = addr;
                } else if (args[i].tag == ARG_FLOAT) {
                    fn_Push()(amx, float_to_cell(args[i].f32));
                } else {
                    fn_Push()(amx, args[i].i32);
                }
            }
            fn_Push()(amx, (cell)res_id);

            fn_Exec()(amx, NULL, pub_idx);
            if (first_heap_addr >= 0) {
                fn_Release()(amx, first_heap_addr);
            }
        }
    }

    if (res_id != 0) {
        result_free_if_ephemeral(res_id);
    }
    if (args) {
        for (uint16_t i = 0; i < arg_count; i += 1) free(args[i].str);
        free(args);
    }
    free(cb_name);
}

static void dispatch_error_event(WireReader *r) {
    uint32_t amx_id = wire_read_u32(r);
    uint32_t handle_id = wire_read_u32(r);
    int32_t err_code = wire_read_i32(r);
    char *sqlstate = wire_read_str_dup(r);
    char *err_msg = wire_read_str_dup(r);
    char *cb_name = wire_read_str_dup(r);
    char *query = wire_read_str_dup(r);

    AMX *amx = find_amx_by_id(amx_id);
    if (!r->err && amx) {
        int pub_idx = -1;
        if (fn_FindPublic()(amx, "OnPgError", &pub_idx) == AMX_ERR_NONE) {
            /* forward OnPgError(Pg:handle, errorid, const sqlstate[], const error[], const callback[], const query[]); */
            cell heap_start = 0;
            fn_PushString()(amx, &heap_start, NULL, query ? query : "", 0, 0);
            fn_PushString()(amx, NULL, NULL, cb_name ? cb_name : "", 0, 0);
            fn_PushString()(amx, NULL, NULL, err_msg ? err_msg : "", 0, 0);
            fn_PushString()(amx, NULL, NULL, sqlstate ? sqlstate : "", 0, 0);
            fn_Push()(amx, (cell)err_code);
            fn_Push()(amx, (cell)handle_id);
            fn_Exec()(amx, NULL, pub_idx);
            fn_Release()(amx, heap_start);
        }
    }

    free(sqlstate); free(err_msg); free(cb_name); free(query);
}

/* ==================== Plugin Entrypoints ==================== */

static const AMX_NATIVE_INFO g_natives[] = {
    /* Connection & Options */
    { "pg_init_options", n_pg_init_options },
    { "pg_set_option", n_pg_set_option },
    { "pg_connect", n_pg_connect },
    { "pg_connect_uri", n_pg_connect_uri },
    { "pg_connect_file", n_pg_connect_file },
    { "pg_close", n_pg_close },
    { "pg_pending_queries", n_pg_pending_queries },
    { "pg_errno", n_pg_errno },
    { "pg_error", n_pg_error },
    { "pg_sqlstate", n_pg_sqlstate },
    { "pg_stat", n_pg_stat },

    /* Parameterized Statements (0-IPC builder) */
    { "pg_stmt", n_pg_stmt },
    { "pg_bind_int", n_pg_bind_int },
    { "pg_bind_float", n_pg_bind_float },
    { "pg_bind_bool", n_pg_bind_bool },
    { "pg_bind_str", n_pg_bind_str },
    { "pg_bind_null", n_pg_bind_null },
    { "pg_stmt_free", n_pg_stmt_free },

    /* Execution */
    { "pg_exec", n_pg_exec },
    { "pg_exec_ordered", n_pg_exec_ordered },
    { "pg_exec_sync", n_pg_exec_sync },
    { "pg_exec_raw", n_pg_exec_raw },
    { "pg_exec_raw_sync", n_pg_exec_raw_sync },

    /* Zero-IPC Result Readers */
    { "pg_rows", n_pg_rows },
    { "pg_cols", n_pg_cols },
    { "pg_results", n_pg_results },
    { "pg_select_result", n_pg_select_result },
    { "pg_affected", n_pg_affected },
    { "pg_insert_id", n_pg_insert_id },
    { "pg_exec_time_us", n_pg_exec_time_us },
    { "pg_query_str", n_pg_query_str },
    { "pg_col_name", n_pg_col_name },
    { "pg_col_type", n_pg_col_type },
    { "pg_is_null", n_pg_is_null },
    { "pg_is_null_idx", n_pg_is_null_idx },
    { "pg_int", n_pg_int },
    { "pg_int_idx", n_pg_int_idx },
    { "pg_float", n_pg_float },
    { "pg_float_idx", n_pg_float_idx },
    { "pg_bool", n_pg_bool },
    { "pg_bool_idx", n_pg_bool_idx },
    { "pg_str", n_pg_str },
    { "pg_str_idx", n_pg_str_idx },
    { "pg_scan", n_pg_scan },
    { "pg_scan_cols", n_pg_scan_cols },
    { "pg_result_keep", n_pg_result_keep },
    { "pg_result_free", n_pg_result_free },
    { "pg_result_is_valid", n_pg_result_is_valid },

    /* Pinned Transactions & Savepoints */
    { "pg_tx_begin", n_pg_tx_begin },
    { "pg_tx_exec", n_pg_tx_exec },
    { "pg_tx_exec_sync", n_pg_tx_exec_sync },
    { "pg_tx_commit", n_pg_tx_commit },
    { "pg_tx_rollback", n_pg_tx_rollback },
    { "pg_tx_is_active", n_pg_tx_is_active },
    { "pg_tx_savepoint", n_pg_tx_savepoint },
    { "pg_tx_rollback_to", n_pg_tx_rollback_to },
    { "pg_tx_release_savepoint", n_pg_tx_release_savepoint },

    /* Atomic Retryable Batch Transactions */
    { "pg_batch_create", n_pg_batch_create },
    { "pg_batch_add", n_pg_batch_add },
    { "pg_batch_add_raw", n_pg_batch_add_raw },
    { "pg_batch_exec", n_pg_batch_exec },
    { "pg_batch_exec_sync", n_pg_batch_exec_sync },
    { "pg_batch_discard", n_pg_batch_discard },
    { NULL, NULL }
};

PLUGIN_EXPORT unsigned int PLUGIN_CALL Supports(void) {
    return SUPPORTS_VERSION | SUPPORTS_AMX_NATIVES | SUPPORTS_PROCESS_TICK;
}

PLUGIN_EXPORT bool PLUGIN_CALL Load(void **ppData) {
    g_logprintf = (logprintf_t)ppData[PLUGIN_DATA_LOGPRINTF];
    g_amx_funcs = (void **)ppData[PLUGIN_DATA_AMX_EXPORTS];
    memset(g_amx_slots, 0, sizeof(g_amx_slots));

    g_ipc = ipc_create();
    if (!g_ipc || !ipc_connect_or_spawn(g_ipc)) {
        if (g_logprintf) {
            g_logprintf(" >> samp-pgsql: failed to connect or spawn samp-pgsql-daemon.");
        }
        return false;
    }

    int32_t pong = 0;
    if (!rpc_int(OP_PING, NULL, &pong, NULL) || pong != 1) {
        if (g_logprintf) {
            g_logprintf(" >> samp-pgsql: daemon ping failed.");
        }
        return false;
    }

    if (g_logprintf) {
        g_logprintf(" >> samp-pgsql v0.2.0 (TypeScript Bun daemon + Zero-IPC C11 shim) loaded.");
    }
    return true;
}

PLUGIN_EXPORT void PLUGIN_CALL Unload(void) {
    stmt_free_all();
    result_free_all();
    ipc_destroy(g_ipc);
    g_ipc = NULL;
    if (g_logprintf) {
        g_logprintf(" >> samp-pgsql unloaded.");
    }
}

PLUGIN_EXPORT int PLUGIN_CALL AmxLoad(AMX *amx) {
    for (int i = 0; i < MAX_AMX_INSTANCES; i += 1) {
        if (g_amx_slots[i].amx == NULL) {
            g_amx_slots[i].amx = amx;
            g_amx_slots[i].id = g_next_amx_id++;
            break;
        }
    }
    return fn_Register()(amx, g_natives, -1);
}

PLUGIN_EXPORT int PLUGIN_CALL AmxUnload(AMX *amx) {
    for (int i = 0; i < MAX_AMX_INSTANCES; i += 1) {
        if (g_amx_slots[i].amx == amx) {
            g_amx_slots[i].amx = NULL;
            g_amx_slots[i].id = 0;
        }
    }
    return AMX_ERR_NONE;
}

PLUGIN_EXPORT void PLUGIN_CALL ProcessTick(void) {
    if (!g_ipc) return;
    ipc_poll(g_ipc);

    WireFrame evt;
    while (ipc_pop_event(g_ipc, &evt)) {
        WireReader r;
        wire_reader_init(&r, evt.payload, evt.len);
        uint8_t op = wire_read_u8(&r);
        (void)wire_read_u32(&r);
        if (op == OP_EVT_CALLBACK) {
            dispatch_callback_event(&r);
        } else if (op == OP_EVT_ERROR) {
            dispatch_error_event(&r);
        }
        free(evt.payload);
    }
}
