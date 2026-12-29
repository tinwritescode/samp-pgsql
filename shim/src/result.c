#include "result.h"

#include <ctype.h>
#include <stdlib.h>
#include <string.h>

#define INITIAL_RESULT_CAP 32

static PgResult **g_results = NULL;
static size_t g_result_count = 0;
static size_t g_result_cap = 0;
static uint32_t g_next_result_id = 1;

static void destroy_result_obj(PgResult *res) {
    if (!res) return;
    free(res->query);
    if (res->sets) {
        for (uint16_t s = 0; s < res->set_count; s += 1) {
            PgResultSet *rs = &res->sets[s];
            if (rs->fields) {
                for (uint16_t f = 0; f < rs->field_count; f += 1) {
                    free(rs->fields[f].name);
                }
                free(rs->fields);
            }
            if (rs->cells) {
                size_t total = (size_t)rs->row_count * (size_t)rs->field_count;
                for (size_t i = 0; i < total; i += 1) {
                    free(rs->cells[i]);
                }
                free(rs->cells);
            }
        }
        free(res->sets);
    }
    free(res);
}

static PgResult *find_result(uint32_t res_id, size_t *out_idx) {
    if (res_id == 0) return NULL;
    for (size_t i = 0; i < g_result_count; i += 1) {
        if (g_results[i] && g_results[i]->id == res_id) {
            if (out_idx) *out_idx = i;
            return g_results[i];
        }
    }
    return NULL;
}

uint32_t result_decode_and_store(WireReader *r, bool kept) {
    PgResult *res = (PgResult *)calloc(1, sizeof(PgResult));
    if (!res) return 0;

    res->query = wire_read_str_dup(r);
    res->exec_time_us = wire_read_u32(r);
    res->set_count = wire_read_u16(r);
    res->active_set = 0;
    res->kept = kept;

    if (r->err) {
        destroy_result_obj(res);
        return 0;
    }

    if (res->set_count > 0) {
        res->sets = (PgResultSet *)calloc(res->set_count, sizeof(PgResultSet));
        if (!res->sets) {
            destroy_result_obj(res);
            return 0;
        }
        for (uint16_t s = 0; s < res->set_count; s += 1) {
            PgResultSet *rs = &res->sets[s];
            rs->affected_rows = wire_read_i32(r);
            rs->insert_id = wire_read_i32(r);
            rs->field_count = wire_read_u16(r);
            if (rs->field_count > 0) {
                rs->fields = (PgResultField *)calloc(rs->field_count, sizeof(PgResultField));
                if (!rs->fields) {
                    destroy_result_obj(res);
                    return 0;
                }
                for (uint16_t f = 0; f < rs->field_count; f += 1) {
                    rs->fields[f].name = wire_read_str_dup(r);
                    rs->fields[f].field_type = wire_read_i32(r);
                }
            }
            rs->row_count = wire_read_u32(r);
            if (r->err) {
                destroy_result_obj(res);
                return 0;
            }
            size_t total_cells = (size_t)rs->row_count * (size_t)rs->field_count;
            if (total_cells > 0) {
                rs->cells = (char **)calloc(total_cells, sizeof(char *));
                if (!rs->cells) {
                    destroy_result_obj(res);
                    return 0;
                }
                for (size_t c = 0; c < total_cells; c += 1) {
                    uint8_t is_null = wire_read_u8(r);
                    if (is_null == 0) {
                        rs->cells[c] = wire_read_str_dup(r);
                    }
                    if (r->err) {
                        destroy_result_obj(res);
                        return 0;
                    }
                }
            }
        }
    }

    if (g_result_count == g_result_cap) {
        size_t next = g_result_cap == 0 ? INITIAL_RESULT_CAP : g_result_cap * 2;
        PgResult **arr = (PgResult **)realloc(g_results, next * sizeof(PgResult *));
        if (!arr) {
            destroy_result_obj(res);
            return 0;
        }
        g_results = arr;
        g_result_cap = next;
    }

    res->id = g_next_result_id++;
    if (g_next_result_id == 0) g_next_result_id = 1;
    g_results[g_result_count++] = res;
    return res->id;
}

PgResult *result_get(uint32_t res_id) {
    return find_result(res_id, NULL);
}

const PgResultSet *result_active_set(uint32_t res_id) {
    PgResult *res = find_result(res_id, NULL);
    if (!res || !res->sets || res->active_set >= res->set_count) return NULL;
    return &res->sets[res->active_set];
}

int32_t result_find_col(const PgResultSet *rs, const char *col_name) {
    if (!rs || !col_name) return -1;
    for (uint16_t i = 0; i < rs->field_count; i += 1) {
        if (rs->fields[i].name && strcmp(rs->fields[i].name, col_name) == 0) {
            return (int32_t)i;
        }
    }
    return -1;
}

bool result_keep(uint32_t res_id) {
    PgResult *res = find_result(res_id, NULL);
    if (!res) return false;
    res->kept = true;
    return true;
}

bool result_free(uint32_t res_id) {
    size_t idx = 0;
    PgResult *res = find_result(res_id, &idx);
    if (!res) return false;
    g_results[idx] = g_results[--g_result_count];
    destroy_result_obj(res);
    return true;
}

void result_free_if_ephemeral(uint32_t res_id) {
    size_t idx = 0;
    PgResult *res = find_result(res_id, &idx);
    if (!res || res->kept) return;
    g_results[idx] = g_results[--g_result_count];
    destroy_result_obj(res);
}

void result_free_all(void) {
    for (size_t i = 0; i < g_result_count; i += 1) {
        destroy_result_obj(g_results[i]);
    }
    free(g_results);
    g_results = NULL;
    g_result_count = 0;
    g_result_cap = 0;
}

const char *result_cell_raw(const PgResultSet *rs, uint32_t row, int32_t col, bool *out_found) {
    if (!rs || row >= rs->row_count || col < 0 || (uint32_t)col >= rs->field_count) {
        if (out_found) *out_found = false;
        return NULL;
    }
    if (out_found) *out_found = true;
    return rs->cells[(size_t)row * (size_t)rs->field_count + (size_t)col];
}

bool result_is_null(const PgResultSet *rs, uint32_t row, int32_t col) {
    bool found = false;
    const char *raw = result_cell_raw(rs, row, col, &found);
    return !found || raw == NULL;
}

int32_t result_parse_int(const char *raw, int32_t fallback) {
    if (!raw) return fallback;
    while (*raw && isspace((unsigned char)*raw)) raw += 1;
    if (*raw == '\0') return fallback;
    if ((raw[0] == 't' || raw[0] == 'T') &&
        (raw[1] == '\0' || strcmp(raw, "true") == 0 || strcmp(raw, "TRUE") == 0)) {
        return 1;
    }
    if ((raw[0] == 'f' || raw[0] == 'F') &&
        (raw[1] == '\0' || strcmp(raw, "false") == 0 || strcmp(raw, "FALSE") == 0)) {
        return 0;
    }
    char *end = NULL;
    long v = strtol(raw, &end, 10);
    if (end == raw) return fallback;
    return (int32_t)v;
}

float result_parse_float(const char *raw, float fallback) {
    if (!raw) return fallback;
    while (*raw && isspace((unsigned char)*raw)) raw += 1;
    if (*raw == '\0') return fallback;
    char *end = NULL;
    float v = strtof(raw, &end);
    if (end == raw) return fallback;
    return v;
}

bool result_parse_bool(const char *raw, bool fallback) {
    if (!raw) return fallback;
    while (*raw && isspace((unsigned char)*raw)) raw += 1;
    if (*raw == '\0') return fallback;
    if (raw[0] == 't' || raw[0] == 'T' || raw[0] == '1') return true;
    if (raw[0] == 'f' || raw[0] == 'F' || raw[0] == '0') return false;
    return fallback;
}
