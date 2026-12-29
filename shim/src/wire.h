#ifndef SAMP_PGSQL_WIRE_H
#define SAMP_PGSQL_WIRE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Matches daemon/src/wire.ts Opcode enum 1:1 */
enum PgWireOpcode {
    OP_PING = 0x01,
    OP_INIT_OPTIONS = 0x02,
    OP_SET_OPTION = 0x03,
    OP_CONNECT = 0x04,
    OP_CONNECT_URI = 0x05,
    OP_CONNECT_FILE = 0x06,
    OP_CLOSE = 0x07,
    OP_UNPROCESSED_QUERIES = 0x08,
    OP_ERRNO = 0x09,
    OP_ERROR = 0x0A,
    OP_SQLSTATE = 0x0B,
    OP_STAT = 0x0C,

    OP_ESCAPE_STRING = 0x10,
    OP_ESCAPE_IDENTIFIER = 0x11,
    OP_FORMAT = 0x12,

    OP_TQUERY = 0x20,
    OP_PQUERY = 0x21,
    OP_QUERY = 0x22,
    OP_TQUERY_FILE = 0x23,
    OP_QUERY_FILE = 0x24,

    OP_CACHE_GET_ROW_COUNT = 0x30,
    OP_CACHE_GET_FIELD_COUNT = 0x31,
    OP_CACHE_GET_RESULT_COUNT = 0x32,
    OP_CACHE_GET_FIELD_NAME = 0x33,
    OP_CACHE_GET_FIELD_TYPE = 0x34,
    OP_CACHE_SET_RESULT = 0x35,
    OP_CACHE_GET_VALUE_INDEX = 0x36,
    OP_CACHE_GET_VALUE_INDEX_INT = 0x37,
    OP_CACHE_GET_VALUE_INDEX_FLOAT = 0x38,
    OP_CACHE_IS_VALUE_INDEX_NULL = 0x39,
    OP_CACHE_GET_VALUE_NAME = 0x3A,
    OP_CACHE_GET_VALUE_NAME_INT = 0x3B,
    OP_CACHE_GET_VALUE_NAME_FLOAT = 0x3C,
    OP_CACHE_IS_VALUE_NAME_NULL = 0x3D,
    OP_CACHE_SAVE = 0x3E,
    OP_CACHE_DELETE = 0x3F,
    OP_CACHE_SET_ACTIVE = 0x40,
    OP_CACHE_UNSET_ACTIVE = 0x41,
    OP_CACHE_IS_ANY_ACTIVE = 0x42,
    OP_CACHE_IS_VALID = 0x43,
    OP_CACHE_AFFECTED_ROWS = 0x44,
    OP_CACHE_INSERT_ID = 0x45,
    OP_CACHE_GET_EXEC_TIME = 0x46,
    OP_CACHE_GET_QUERY_STRING = 0x47,
    OP_CACHE_COMPLETE_CALLBACK = 0x48,

    OP_TX_BEGIN = 0x50,
    OP_TX_QUERY = 0x51,
    OP_TX_TQUERY = 0x52,
    OP_TX_COMMIT = 0x53,
    OP_TX_ROLLBACK = 0x54,
    OP_TX_IS_ACTIVE = 0x55,
    OP_TX_SAVEPOINT = 0x56,
    OP_TX_ROLLBACK_TO = 0x57,
    OP_TX_RELEASE_SAVEPOINT = 0x58,

    OP_BATCH_CREATE = 0x60,
    OP_BATCH_ADD = 0x61,
    OP_BATCH_EXEC = 0x62,
    OP_BATCH_EXEC_SYNC = 0x63,
    OP_BATCH_DISCARD = 0x64,

    OP_RES_INT = 0x80,
    OP_RES_FLOAT = 0x81,
    OP_RES_STRING = 0x82,
    OP_RES_ERROR = 0x83,

    OP_EVT_CALLBACK = 0xE0,
    OP_EVT_QUERY_ERROR = 0xE1
};

enum PgArgTag {
    ARG_INT = 1,
    ARG_FLOAT = 2,
    ARG_STRING = 3
};

typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
} WireWriter;

typedef struct {
    const uint8_t *data;
    size_t len;
    size_t pos;
    bool err;
} WireReader;

typedef struct {
    uint8_t *payload;
    uint32_t len;
} WireFrame;

typedef struct PgIpcClient PgIpcClient;

void wire_writer_init(WireWriter *w);
void wire_writer_free(WireWriter *w);
bool wire_write_u8(WireWriter *w, uint8_t v);
bool wire_write_u16(WireWriter *w, uint16_t v);
bool wire_write_u32(WireWriter *w, uint32_t v);
bool wire_write_i32(WireWriter *w, int32_t v);
bool wire_write_f32(WireWriter *w, float v);
bool wire_write_str(WireWriter *w, const char *s);

void wire_reader_init(WireReader *r, const uint8_t *data, size_t len);
uint8_t wire_read_u8(WireReader *r);
uint16_t wire_read_u16(WireReader *r);
uint32_t wire_read_u32(WireReader *r);
int32_t wire_read_i32(WireReader *r);
float wire_read_f32(WireReader *r);
/* Allocates NUL-terminated copy; caller must free(). */
char *wire_read_str_dup(WireReader *r);

PgIpcClient *ipc_create(void);
void ipc_destroy(PgIpcClient *client);

/*
 * Connects to PG_BRIDGE_SOCK (or spawns samp-pgsql-daemon automatically).
 * Returns true on success.
 */
bool ipc_connect_or_spawn(PgIpcClient *client);

/*
 * Sends a framed request and blocks until its matching requestId response arrives.
 * Any interleaved async events (requestId == 0) are queued for ipc_pop_event().
 */
bool ipc_rpc(PgIpcClient *client, uint8_t opcode, const WireWriter *body, WireFrame *out_resp);

/* Non-blocking drain of socket into internal event queue (call from ProcessTick). */
void ipc_poll(PgIpcClient *client);

/* Pops next queued async event frame (caller must free(out_evt->payload)). */
bool ipc_pop_event(PgIpcClient *client, WireFrame *out_evt);

#endif /* SAMP_PGSQL_WIRE_H */
