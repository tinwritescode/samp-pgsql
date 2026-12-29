#ifndef SAMP_PGSQL_STMT_H
#define SAMP_PGSQL_STMT_H

#include "wire.h"
#include <stdbool.h>
#include <stdint.h>

typedef struct {
    uint8_t tag;
    int32_t i32;
    float f32;
    bool b;
    char *str;
} PgBoundParam;

typedef struct {
    uint32_t id;
    uint32_t handle_id;
    char *sql;
    PgBoundParam *params;
    uint16_t param_count;
    uint16_t param_cap;
} PgStmt;

uint32_t stmt_create(uint32_t handle_id, const char *sql);
bool stmt_bind_null(uint32_t stmt_id);
bool stmt_bind_int(uint32_t stmt_id, int32_t value);
bool stmt_bind_float(uint32_t stmt_id, float value);
bool stmt_bind_bool(uint32_t stmt_id, bool value);
bool stmt_bind_str(uint32_t stmt_id, const char *value);

/*
 * Serializes `sql` + `params[]` of `stmt_id` into `w`, writes `handle_id` to
 * `out_handle_id` (if non-NULL), and consumes (frees) the statement.
 */
bool stmt_write_and_consume(uint32_t stmt_id, WireWriter *w, uint32_t *out_handle_id);

bool stmt_free(uint32_t stmt_id);
void stmt_free_all(void);

#endif /* SAMP_PGSQL_STMT_H */
