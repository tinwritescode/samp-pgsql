#ifndef SAMP_PGSQL_RESULT_H
#define SAMP_PGSQL_RESULT_H

#include "wire.h"
#include <stdbool.h>
#include <stdint.h>

typedef struct {
    char *name;
    int32_t field_type;
} PgResultField;

typedef struct {
    int32_t affected_rows;
    int32_t insert_id;
    uint16_t field_count;
    PgResultField *fields;
    uint32_t row_count;
    /* Flattened row_count * field_count cells; NULL pointer denotes SQL NULL */
    char **cells;
} PgResultSet;

typedef struct {
    uint32_t id;
    char *query;
    uint32_t exec_time_us;
    uint16_t set_count;
    uint16_t active_set;
    PgResultSet *sets;
    bool kept;
} PgResult;

/* Decodes ResultBundle from WireReader and registers a local PgResult handle. */
uint32_t result_decode_and_store(WireReader *r, bool kept);

PgResult *result_get(uint32_t res_id);
const PgResultSet *result_active_set(uint32_t res_id);
int32_t result_find_col(const PgResultSet *rs, const char *col_name);

bool result_keep(uint32_t res_id);
bool result_free(uint32_t res_id);
void result_free_if_ephemeral(uint32_t res_id);
void result_free_all(void);

/* Zero-IPC cell readers with fallback on NULL / out-of-bounds */
bool result_is_null(const PgResultSet *rs, uint32_t row, int32_t col);
const char *result_cell_raw(const PgResultSet *rs, uint32_t row, int32_t col, bool *out_found);
int32_t result_parse_int(const char *raw, int32_t fallback);
float result_parse_float(const char *raw, float fallback);
bool result_parse_bool(const char *raw, bool fallback);

#endif /* SAMP_PGSQL_RESULT_H */
