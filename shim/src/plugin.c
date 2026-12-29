#include "../sdk/samp_abi.h"
#include "wire.h"

#include <stdlib.h>
#include <string.h>

static logprintf_t g_logprintf = NULL;
static void **g_amx_funcs = NULL;
static PgIpcClient *g_ipc = NULL;

/* AMX registry mapping stable numeric amxId -> live AMX* (prevents dangling callbacks on unload). */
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

static bool write_format_args(AMX *amx, cell *params, int first_arg_idx, const char *fmt, WireWriter *w) {
    int total_params = (int)(params[0] / (cell)sizeof(cell));
    /* First pass: count % specifiers */
    uint16_t count = 0;
    for (const char *c = fmt ? fmt : ""; *c; c += 1) {
        if (*c != '%') continue;
        c += 1;
        if (*c == '%') continue;
        if (*c == '.') {
            c += 1;
            while (*c >= '0' && *c <= '9') c += 1;
        }
        if (*c == 'e' || *c == 'q' || *c == 'I' || *c == 's' ||
            *c == 'd' || *c == 'i' || *c == 'f' || *c == 'x' || *c == 'X' || *c == 'b') {
            count += 1;
        }
    }
    if (!wire_write_u16(w, count)) return false;

    int param_idx = first_arg_idx;
    for (const char *c = fmt ? fmt : ""; *c; c += 1) {
        if (*c != '%') continue;
        c += 1;
        if (*c == '%') continue;
        if (*c == '.') {
            c += 1;
            while (*c >= '0' && *c <= '9') c += 1;
        }
        if (*c == 'e' || *c == 'q' || *c == 'I' || *c == 's') {
            char *s = (param_idx <= total_params) ? amx_read_string(amx, params[param_idx]) : NULL;
            wire_write_u8(w, ARG_STRING);
            wire_write_str(w, s ? s : "");
            free(s);
            param_idx += 1;
        } else if (*c == 'f') {
            cell raw = (param_idx <= total_params) ? amx_read_cell_ref(amx, params[param_idx]) : 0;
            wire_write_u8(w, ARG_FLOAT);
            wire_write_f32(w, cell_to_float(raw));
            param_idx += 1;
        } else if (*c == 'd' || *c == 'i' || *c == 'x' || *c == 'X' || *c == 'b') {
            cell raw = (param_idx <= total_params) ? amx_read_cell_ref(amx, params[param_idx]) : 0;
            wire_write_u8(w, ARG_INT);
            wire_write_i32(w, raw);
            param_idx += 1;
        }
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

static bool rpc_float(uint8_t opcode, const WireWriter *body, float *out_val, bool *out_ok) {
    WireFrame resp;
    if (!ipc_rpc(g_ipc, opcode, body, &resp)) return false;
    WireReader r;
    wire_reader_init(&r, resp.payload, resp.len);
    uint8_t res_op = wire_read_u8(&r);
    (void)wire_read_u32(&r);
    if (res_op != OP_RES_FLOAT) {
        free(resp.payload);
        return false;
    }
    uint8_t ok = wire_read_u8(&r);
    float val = wire_read_f32(&r);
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

/* ==================== Connection & Options Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_init_options(AMX *amx, cell *params) {
    (void)amx;
    (void)params;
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
    /* SSL_MODE (3) and APPLICATION_NAME (7) expect string arguments */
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
    free(host);
    free(user);
    free(pass);
    free(db);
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
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0;
    bool ok = rpc_int(OP_CLOSE, &w, &val, NULL);
    wire_writer_free(&w);
    return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_unprocessed_queries(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0;
    bool ok = rpc_int(OP_UNPROCESSED_QUERIES, &w, &val, NULL);
    wire_writer_free(&w);
    return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_errno(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0;
    bool ok = rpc_int(OP_ERRNO, &w, &val, NULL);
    wire_writer_free(&w);
    return ok ? val : 0;
}

static cell handle_string_query_op(AMX *amx, cell *params, uint8_t op) {
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[3]);
    char *str = NULL;
    bool ok = rpc_string(op, &w, &str, NULL);
    wire_writer_free(&w);
    if (!ok) return 0;
    amx_write_string(amx, params[1], str, params[2]);
    cell len = (cell)(str ? strlen(str) : 0);
    free(str);
    return len;
}

static cell AMX_NATIVE_CALL n_pg_error(AMX *amx, cell *params) {
    return handle_string_query_op(amx, params, OP_ERROR);
}

static cell AMX_NATIVE_CALL n_pg_sqlstate(AMX *amx, cell *params) {
    return handle_string_query_op(amx, params, OP_SQLSTATE);
}

static cell AMX_NATIVE_CALL n_pg_stat(AMX *amx, cell *params) {
    return handle_string_query_op(amx, params, OP_STAT);
}

/* ==================== Escape & Format Natives ==================== */

static cell escape_helper(AMX *amx, cell *params, uint8_t op) {
    char *src = amx_read_string(amx, params[1]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[4]);
    wire_write_str(&w, src);
    free(src);
    char *out = NULL;
    bool ok = rpc_string(op, &w, &out, NULL);
    wire_writer_free(&w);
    if (!ok) return 0;
    amx_write_string(amx, params[2], out, params[3]);
    cell len = (cell)(out ? strlen(out) : 0);
    free(out);
    return len;
}

static cell AMX_NATIVE_CALL n_pg_escape_string(AMX *amx, cell *params) {
    return escape_helper(amx, params, OP_ESCAPE_STRING);
}

static cell AMX_NATIVE_CALL n_pg_escape_identifier(AMX *amx, cell *params) {
    return escape_helper(amx, params, OP_ESCAPE_IDENTIFIER);
}

static cell AMX_NATIVE_CALL n_pg_format(AMX *amx, cell *params) {
    char *fmt = amx_read_string(amx, params[4]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, fmt);
    write_format_args(amx, params, 5, fmt, &w);
    free(fmt);
    char *out = NULL;
    bool ok = rpc_string(OP_FORMAT, &w, &out, NULL);
    wire_writer_free(&w);
    if (!ok) return 0;
    amx_write_string(amx, params[2], out, params[3]);
    cell len = (cell)(out ? strlen(out) : 0);
    free(out);
    return len;
}

/* ==================== Query Natives ==================== */

static cell async_query_helper(AMX *amx, cell *params, uint8_t op) {
    char *query_or_file = amx_read_string(amx, params[2]);
    char *cb = amx_read_string(amx, params[3]);
    char *fmt = amx_read_string(amx, params[4]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, query_or_file);
    wire_write_str(&w, cb);
    write_callback_args(amx, params, 5, fmt, &w);
    free(query_or_file);
    free(cb);
    free(fmt);
    int32_t res = 0;
    bool ok = rpc_int(op, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tquery(AMX *amx, cell *params) {
    return async_query_helper(amx, params, OP_TQUERY);
}

static cell AMX_NATIVE_CALL n_pg_pquery(AMX *amx, cell *params) {
    return async_query_helper(amx, params, OP_PQUERY);
}

static cell AMX_NATIVE_CALL n_pg_tquery_file(AMX *amx, cell *params) {
    return async_query_helper(amx, params, OP_TQUERY_FILE);
}

static cell sync_query_helper(AMX *amx, cell *params, uint8_t op) {
    char *query_or_file = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, query_or_file);
    wire_write_u8(&w, params[3] ? 1 : 0);
    free(query_or_file);
    int32_t cache_id = 0;
    bool ok = rpc_int(op, &w, &cache_id, NULL);
    wire_writer_free(&w);
    return ok ? cache_id : 0;
}

static cell AMX_NATIVE_CALL n_pg_query(AMX *amx, cell *params) {
    return sync_query_helper(amx, params, OP_QUERY);
}

static cell AMX_NATIVE_CALL n_pg_query_file(AMX *amx, cell *params) {
    return sync_query_helper(amx, params, OP_QUERY_FILE);
}

/* ==================== Cache Natives ==================== */

static cell cache_count_ref_helper(AMX *amx, cell *params, uint8_t op) {
    int32_t val = 0;
    bool ok_flag = false;
    if (!rpc_int(op, NULL, &val, &ok_flag) || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[1], val) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_row_count(AMX *amx, cell *params) {
    return cache_count_ref_helper(amx, params, OP_CACHE_GET_ROW_COUNT);
}
static cell AMX_NATIVE_CALL n_pg_cache_get_field_count(AMX *amx, cell *params) {
    return cache_count_ref_helper(amx, params, OP_CACHE_GET_FIELD_COUNT);
}
static cell AMX_NATIVE_CALL n_pg_cache_get_result_count(AMX *amx, cell *params) {
    return cache_count_ref_helper(amx, params, OP_CACHE_GET_RESULT_COUNT);
}

static cell AMX_NATIVE_CALL n_pg_cache_get_field_name(AMX *amx, cell *params) {
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    char *name = NULL;
    bool ok_flag = false;
    bool ok = rpc_string(OP_CACHE_GET_FIELD_NAME, &w, &name, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) {
        free(name);
        return 0;
    }
    amx_write_string(amx, params[2], name, params[3]);
    free(name);
    return 1;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_field_type(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = -1;
    bool ok = rpc_int(OP_CACHE_GET_FIELD_TYPE, &w, &val, NULL);
    wire_writer_free(&w);
    return ok ? val : -1;
}

static cell AMX_NATIVE_CALL n_pg_cache_set_result(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0;
    bool ok = rpc_int(OP_CACHE_SET_RESULT, &w, &val, NULL);
    wire_writer_free(&w);
    return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_value_index(AMX *amx, cell *params) {
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    char *str = NULL;
    bool ok_flag = false;
    bool ok = rpc_string(OP_CACHE_GET_VALUE_INDEX, &w, &str, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) {
        free(str);
        return 0;
    }
    amx_write_string(amx, params[3], str, params[4]);
    free(str);
    return 1;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_value_index_int(AMX *amx, cell *params) {
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    int32_t val = 0;
    bool ok_flag = false;
    bool ok = rpc_int(OP_CACHE_GET_VALUE_INDEX_INT, &w, &val, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[3], val) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_value_index_float(AMX *amx, cell *params) {
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    float val = 0.0f;
    bool ok_flag = false;
    bool ok = rpc_float(OP_CACHE_GET_VALUE_INDEX_FLOAT, &w, &val, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[3], float_to_cell(val)) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_is_value_index_null(AMX *amx, cell *params) {
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    int32_t val = 0;
    bool ok_flag = false;
    bool ok = rpc_int(OP_CACHE_IS_VALUE_INDEX_NULL, &w, &val, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[3], val ? 1 : 0) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_value_name(AMX *amx, cell *params) {
    char *col = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, col);
    free(col);
    char *str = NULL;
    bool ok_flag = false;
    bool ok = rpc_string(OP_CACHE_GET_VALUE_NAME, &w, &str, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) {
        free(str);
        return 0;
    }
    amx_write_string(amx, params[3], str, params[4]);
    free(str);
    return 1;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_value_name_int(AMX *amx, cell *params) {
    char *col = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, col);
    free(col);
    int32_t val = 0;
    bool ok_flag = false;
    bool ok = rpc_int(OP_CACHE_GET_VALUE_NAME_INT, &w, &val, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[3], val) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_value_name_float(AMX *amx, cell *params) {
    char *col = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, col);
    free(col);
    float val = 0.0f;
    bool ok_flag = false;
    bool ok = rpc_float(OP_CACHE_GET_VALUE_NAME_FLOAT, &w, &val, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[3], float_to_cell(val)) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_is_value_name_null(AMX *amx, cell *params) {
    char *col = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, col);
    free(col);
    int32_t val = 0;
    bool ok_flag = false;
    bool ok = rpc_int(OP_CACHE_IS_VALUE_NAME_NULL, &w, &val, &ok_flag);
    wire_writer_free(&w);
    if (!ok || !ok_flag) return 0;
    return amx_write_cell_ref(amx, params[3], val ? 1 : 0) ? 1 : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_save(AMX *amx, cell *params) {
    (void)amx; (void)params;
    int32_t val = 0;
    return rpc_int(OP_CACHE_SAVE, NULL, &val, NULL) ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_delete(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_CACHE_DELETE, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_set_active(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_CACHE_SET_ACTIVE, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_unset_active(AMX *amx, cell *params) {
    (void)amx; (void)params;
    int32_t val = 0; return rpc_int(OP_CACHE_UNSET_ACTIVE, NULL, &val, NULL) ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_is_any_active(AMX *amx, cell *params) {
    (void)amx; (void)params;
    int32_t val = 0; return rpc_int(OP_CACHE_IS_ANY_ACTIVE, NULL, &val, NULL) ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_is_valid(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_CACHE_IS_VALID, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_affected_rows(AMX *amx, cell *params) {
    (void)amx; (void)params;
    int32_t val = 0; return rpc_int(OP_CACHE_AFFECTED_ROWS, NULL, &val, NULL) ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_insert_id(AMX *amx, cell *params) {
    (void)amx; (void)params;
    int32_t val = 0; return rpc_int(OP_CACHE_INSERT_ID, NULL, &val, NULL) ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_exec_time(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w; wire_writer_init(&w); wire_write_u32(&w, (uint32_t)params[1]);
    int32_t val = 0; bool ok = rpc_int(OP_CACHE_GET_EXEC_TIME, &w, &val, NULL);
    wire_writer_free(&w); return ok ? val : 0;
}

static cell AMX_NATIVE_CALL n_pg_cache_get_query_string(AMX *amx, cell *params) {
    char *str = NULL;
    bool ok_flag = false;
    if (!rpc_string(OP_CACHE_GET_QUERY_STRING, NULL, &str, &ok_flag) || !ok_flag) {
        free(str);
        return 0;
    }
    amx_write_string(amx, params[1], str, params[2]);
    free(str);
    return 1;
}

/* ==================== Transaction & Batch Natives ==================== */

static cell AMX_NATIVE_CALL n_pg_tx_begin(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, (uint32_t)params[2]);
    wire_write_u8(&w, params[3] ? 1 : 0);
    int32_t tx_id = 0;
    bool ok = rpc_int(OP_TX_BEGIN, &w, &tx_id, NULL);
    wire_writer_free(&w);
    return ok ? tx_id : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_query(AMX *amx, cell *params) {
    return sync_query_helper(amx, params, OP_TX_QUERY);
}

static cell AMX_NATIVE_CALL n_pg_tx_tquery(AMX *amx, cell *params) {
    return async_query_helper(amx, params, OP_TX_TQUERY);
}

static cell AMX_NATIVE_CALL n_pg_tx_commit(AMX *amx, cell *params) {
    char *cb = amx_read_string(amx, params[2]);
    char *fmt = amx_read_string(amx, params[3]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, cb);
    write_callback_args(amx, params, 4, fmt, &w);
    free(cb);
    free(fmt);
    int32_t res = 0;
    bool ok = rpc_int(OP_TX_COMMIT, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_rollback(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t res = 0;
    bool ok = rpc_int(OP_TX_ROLLBACK, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_is_active(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t res = 0;
    bool ok = rpc_int(OP_TX_IS_ACTIVE, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell tx_savepoint_helper(AMX *amx, cell *params, uint8_t op) {
    char *name = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, name);
    free(name);
    int32_t res = 0;
    bool ok = rpc_int(op, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_tx_savepoint(AMX *amx, cell *params) {
    return tx_savepoint_helper(amx, params, OP_TX_SAVEPOINT);
}

static cell AMX_NATIVE_CALL n_pg_tx_rollback_to(AMX *amx, cell *params) {
    return tx_savepoint_helper(amx, params, OP_TX_ROLLBACK_TO);
}

static cell AMX_NATIVE_CALL n_pg_tx_release_savepoint(AMX *amx, cell *params) {
    return tx_savepoint_helper(amx, params, OP_TX_RELEASE_SAVEPOINT);
}

static cell AMX_NATIVE_CALL n_pg_batch_create(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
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
    char *query = amx_read_string(amx, params[2]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_str(&w, query);
    free(query);
    int32_t count = 0;
    bool ok = rpc_int(OP_BATCH_ADD, &w, &count, NULL);
    wire_writer_free(&w);
    return ok ? count : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_exec(AMX *amx, cell *params) {
    char *cb = amx_read_string(amx, params[2]);
    char *fmt = amx_read_string(amx, params[3]);
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u32(&w, find_amx_id(amx));
    wire_write_str(&w, cb);
    write_callback_args(amx, params, 4, fmt, &w);
    free(cb);
    free(fmt);
    int32_t res = 0;
    bool ok = rpc_int(OP_BATCH_EXEC, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_exec_sync(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    wire_write_u8(&w, params[2] ? 1 : 0);
    int32_t cache_id = 0;
    bool ok = rpc_int(OP_BATCH_EXEC_SYNC, &w, &cache_id, NULL);
    wire_writer_free(&w);
    return ok ? cache_id : 0;
}

static cell AMX_NATIVE_CALL n_pg_batch_discard(AMX *amx, cell *params) {
    (void)amx;
    WireWriter w;
    wire_writer_init(&w);
    wire_write_u32(&w, (uint32_t)params[1]);
    int32_t res = 0;
    bool ok = rpc_int(OP_BATCH_DISCARD, &w, &res, NULL);
    wire_writer_free(&w);
    return ok ? res : 0;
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
    uint32_t cache_id = wire_read_u32(r);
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

    AMX *amx = find_amx_by_id(amx_id);
    if (!r->err && amx && cb_name && cb_name[0]) {
        int pub_idx = -1;
        if (fn_FindPublic()(amx, cb_name, &pub_idx) == AMX_ERR_NONE) {
            /* Activate cache strictly around amx_Exec on main server thread */
            WireWriter act;
            wire_writer_init(&act);
            wire_write_u32(&act, cache_id);
            rpc_int(OP_CACHE_SET_ACTIVE, &act, NULL, NULL);
            wire_writer_free(&act);

            cell first_heap_addr = -1;
            /* Pawn stack expects arguments pushed in reverse order */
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

            fn_Exec()(amx, NULL, pub_idx);
            if (first_heap_addr >= 0) {
                fn_Release()(amx, first_heap_addr);
            }
        }
    }

    /* Always finalize cache lifetime (frees unless user called pg_cache_save) */
    WireWriter done;
    wire_writer_init(&done);
    wire_write_u32(&done, cache_id);
    rpc_int(OP_CACHE_COMPLETE_CALLBACK, &done, NULL, NULL);
    wire_writer_free(&done);

    if (args) {
        for (uint16_t i = 0; i < arg_count; i += 1) free(args[i].str);
        free(args);
    }
    free(cb_name);
}

static void dispatch_query_error_event(WireReader *r) {
    uint32_t amx_id = wire_read_u32(r);
    int32_t err_code = wire_read_i32(r);
    char *sqlstate = wire_read_str_dup(r);
    char *err_msg = wire_read_str_dup(r);
    char *cb_name = wire_read_str_dup(r);
    char *query = wire_read_str_dup(r);
    uint32_t handle_id = wire_read_u32(r);

    AMX *amx = find_amx_by_id(amx_id);
    if (!r->err && amx) {
        int pub_idx = -1;
        if (fn_FindPublic()(amx, "OnPgQueryError", &pub_idx) == AMX_ERR_NONE) {
            /* forward OnPgQueryError(errorid, const sqlstate[], const error[], const callback[], const query[], Pg:handle); */
            cell heap_start = 0;
            fn_Push()(amx, (cell)handle_id);
            fn_PushString()(amx, &heap_start, NULL, query ? query : "", 0, 0);
            fn_PushString()(amx, NULL, NULL, cb_name ? cb_name : "", 0, 0);
            fn_PushString()(amx, NULL, NULL, err_msg ? err_msg : "", 0, 0);
            fn_PushString()(amx, NULL, NULL, sqlstate ? sqlstate : "", 0, 0);
            fn_Push()(amx, (cell)err_code);
            fn_Exec()(amx, NULL, pub_idx);
            fn_Release()(amx, heap_start);
        }
    }

    free(sqlstate);
    free(err_msg);
    free(cb_name);
    free(query);
}

/* ==================== Plugin Entrypoints ==================== */

static const AMX_NATIVE_INFO g_natives[] = {
    { "pg_init_options", n_pg_init_options },
    { "pg_set_option", n_pg_set_option },
    { "pg_connect", n_pg_connect },
    { "pg_connect_uri", n_pg_connect_uri },
    { "pg_connect_file", n_pg_connect_file },
    { "pg_close", n_pg_close },
    { "pg_unprocessed_queries", n_pg_unprocessed_queries },
    { "pg_errno", n_pg_errno },
    { "pg_error", n_pg_error },
    { "pg_sqlstate", n_pg_sqlstate },
    { "pg_stat", n_pg_stat },
    { "pg_escape_string", n_pg_escape_string },
    { "pg_escape_identifier", n_pg_escape_identifier },
    { "pg_format", n_pg_format },
    { "pg_tquery", n_pg_tquery },
    { "pg_pquery", n_pg_pquery },
    { "pg_query", n_pg_query },
    { "pg_tquery_file", n_pg_tquery_file },
    { "pg_query_file", n_pg_query_file },
    { "pg_cache_get_row_count", n_pg_cache_get_row_count },
    { "pg_cache_get_field_count", n_pg_cache_get_field_count },
    { "pg_cache_get_result_count", n_pg_cache_get_result_count },
    { "pg_cache_get_field_name", n_pg_cache_get_field_name },
    { "pg_cache_get_field_type", n_pg_cache_get_field_type },
    { "pg_cache_set_result", n_pg_cache_set_result },
    { "pg_cache_get_value_index", n_pg_cache_get_value_index },
    { "pg_cache_get_value_index_int", n_pg_cache_get_value_index_int },
    { "pg_cache_get_value_index_float", n_pg_cache_get_value_index_float },
    { "pg_cache_is_value_index_null", n_pg_cache_is_value_index_null },
    { "pg_cache_get_value_name", n_pg_cache_get_value_name },
    { "pg_cache_get_value_name_int", n_pg_cache_get_value_name_int },
    { "pg_cache_get_value_name_float", n_pg_cache_get_value_name_float },
    { "pg_cache_is_value_name_null", n_pg_cache_is_value_name_null },
    { "pg_cache_save", n_pg_cache_save },
    { "pg_cache_delete", n_pg_cache_delete },
    { "pg_cache_set_active", n_pg_cache_set_active },
    { "pg_cache_unset_active", n_pg_cache_unset_active },
    { "pg_cache_is_any_active", n_pg_cache_is_any_active },
    { "pg_cache_is_valid", n_pg_cache_is_valid },
    { "pg_cache_affected_rows", n_pg_cache_affected_rows },
    { "pg_cache_insert_id", n_pg_cache_insert_id },
    { "pg_cache_get_query_exec_time", n_pg_cache_get_exec_time },
    { "pg_cache_get_query_string", n_pg_cache_get_query_string },
    { "pg_tx_begin", n_pg_tx_begin },
    { "pg_tx_query", n_pg_tx_query },
    { "pg_tx_tquery", n_pg_tx_tquery },
    { "pg_tx_commit", n_pg_tx_commit },
    { "pg_tx_rollback", n_pg_tx_rollback },
    { "pg_tx_is_active", n_pg_tx_is_active },
    { "pg_tx_savepoint", n_pg_tx_savepoint },
    { "pg_tx_rollback_to", n_pg_tx_rollback_to },
    { "pg_tx_release_savepoint", n_pg_tx_release_savepoint },
    { "pg_batch_create", n_pg_batch_create },
    { "pg_batch_add", n_pg_batch_add },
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
        g_logprintf(" >> samp-pgsql v0.1.0 (TypeScript Bun daemon + C shim) loaded.");
    }
    return true;
}

PLUGIN_EXPORT void PLUGIN_CALL Unload(void) {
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
        (void)wire_read_u32(&r); /* requestId == 0 */
        if (op == OP_EVT_CALLBACK) {
            dispatch_callback_event(&r);
        } else if (op == OP_EVT_QUERY_ERROR) {
            dispatch_query_error_event(&r);
        }
        free(evt.payload);
    }
}
