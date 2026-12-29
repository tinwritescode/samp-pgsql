#include "stmt.h"

#include <stdlib.h>
#include <string.h>

#define INITIAL_STMT_CAP 32

static PgStmt **g_stmts = NULL;
static size_t g_stmt_count = 0;
static size_t g_stmt_cap = 0;
static uint32_t g_next_stmt_id = 1;

static char *dup_str(const char *s) {
    const char *src = s ? s : "";
    size_t len = strlen(src);
    char *out = (char *)malloc(len + 1);
    if (!out) return NULL;
    memcpy(out, src, len + 1);
    return out;
}

static void destroy_stmt_obj(PgStmt *st) {
    if (!st) return;
    free(st->sql);
    for (uint16_t i = 0; i < st->param_count; i += 1) {
        free(st->params[i].str);
    }
    free(st->params);
    free(st);
}

static PgStmt *find_stmt(uint32_t stmt_id, size_t *out_idx) {
    if (stmt_id == 0) return NULL;
    for (size_t i = 0; i < g_stmt_count; i += 1) {
        if (g_stmts[i] && g_stmts[i]->id == stmt_id) {
            if (out_idx) *out_idx = i;
            return g_stmts[i];
        }
    }
    return NULL;
}

static PgBoundParam *append_param(uint32_t stmt_id) {
    PgStmt *st = find_stmt(stmt_id, NULL);
    if (!st) return NULL;
    if (st->param_count == st->param_cap) {
        uint16_t next = st->param_cap == 0 ? 8 : (uint16_t)(st->param_cap * 2);
        if (next <= st->param_cap) return NULL;
        PgBoundParam *arr = (PgBoundParam *)realloc(st->params, (size_t)next * sizeof(PgBoundParam));
        if (!arr) return NULL;
        st->params = arr;
        st->param_cap = next;
    }
    PgBoundParam *slot = &st->params[st->param_count++];
    memset(slot, 0, sizeof(*slot));
    return slot;
}

uint32_t stmt_create(uint32_t handle_id, const char *sql) {
    if (g_stmt_count == g_stmt_cap) {
        size_t next = g_stmt_cap == 0 ? INITIAL_STMT_CAP : g_stmt_cap * 2;
        PgStmt **arr = (PgStmt **)realloc(g_stmts, next * sizeof(PgStmt *));
        if (!arr) return 0;
        g_stmts = arr;
        g_stmt_cap = next;
    }

    PgStmt *st = (PgStmt *)calloc(1, sizeof(PgStmt));
    if (!st) return 0;
    st->sql = dup_str(sql);
    if (!st->sql) {
        free(st);
        return 0;
    }
    st->handle_id = handle_id;
    st->id = g_next_stmt_id++;
    if (g_next_stmt_id == 0) g_next_stmt_id = 1;

    g_stmts[g_stmt_count++] = st;
    return st->id;
}

bool stmt_bind_null(uint32_t stmt_id) {
    PgBoundParam *p = append_param(stmt_id);
    if (!p) return false;
    p->tag = PARAM_NULL;
    return true;
}

bool stmt_bind_int(uint32_t stmt_id, int32_t value) {
    PgBoundParam *p = append_param(stmt_id);
    if (!p) return false;
    p->tag = PARAM_INT;
    p->i32 = value;
    return true;
}

bool stmt_bind_float(uint32_t stmt_id, float value) {
    PgBoundParam *p = append_param(stmt_id);
    if (!p) return false;
    p->tag = PARAM_FLOAT;
    p->f32 = value;
    return true;
}

bool stmt_bind_bool(uint32_t stmt_id, bool value) {
    PgBoundParam *p = append_param(stmt_id);
    if (!p) return false;
    p->tag = PARAM_BOOL;
    p->b = value;
    return true;
}

bool stmt_bind_str(uint32_t stmt_id, const char *value) {
    PgBoundParam *p = append_param(stmt_id);
    if (!p) return false;
    p->tag = PARAM_STRING;
    p->str = dup_str(value);
    if (!p->str) return false;
    return true;
}

bool stmt_write_and_consume(uint32_t stmt_id, WireWriter *w, uint32_t *out_handle_id) {
    size_t idx = 0;
    PgStmt *st = find_stmt(stmt_id, &idx);
    if (!st) return false;

    if (out_handle_id) *out_handle_id = st->handle_id;

    bool ok = wire_write_str(w, st->sql) && wire_write_u16(w, st->param_count);
    for (uint16_t i = 0; ok && i < st->param_count; i += 1) {
        const PgBoundParam *p = &st->params[i];
        ok = wire_write_u8(w, p->tag);
        if (!ok) break;
        if (p->tag == PARAM_INT) ok = wire_write_i32(w, p->i32);
        else if (p->tag == PARAM_FLOAT) ok = wire_write_f32(w, p->f32);
        else if (p->tag == PARAM_BOOL) ok = wire_write_u8(w, p->b ? 1 : 0);
        else if (p->tag == PARAM_STRING) ok = wire_write_str(w, p->str);
    }

    g_stmts[idx] = g_stmts[--g_stmt_count];
    destroy_stmt_obj(st);
    return ok;
}

bool stmt_free(uint32_t stmt_id) {
    size_t idx = 0;
    PgStmt *st = find_stmt(stmt_id, &idx);
    if (!st) return false;
    g_stmts[idx] = g_stmts[--g_stmt_count];
    destroy_stmt_obj(st);
    return true;
}

void stmt_free_all(void) {
    for (size_t i = 0; i < g_stmt_count; i += 1) {
        destroy_stmt_obj(g_stmts[i]);
    }
    free(g_stmts);
    g_stmts = NULL;
    g_stmt_count = 0;
    g_stmt_cap = 0;
}
