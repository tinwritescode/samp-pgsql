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

    OP_EXEC = 0x20,
    OP_EXEC_ORDERED = 0x21,
    OP_EXEC_SYNC = 0x22,

    OP_TX_BEGIN = 0x50,
    OP_TX_EXEC_SYNC = 0x51,
    OP_TX_EXEC = 0x52,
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
    OP_RES_STRING = 0x82,
    OP_RES_ERROR = 0x83,
    OP_RES_RESULT = 0x84,

    OP_EVT_CALLBACK = 0xE0,
    OP_EVT_ERROR = 0xE1
};

enum PgArgTag {
    ARG_INT = 1,
    ARG_FLOAT = 2,
    ARG_STRING = 3
};

enum PgParamTag {
    PARAM_NULL = 0,
    PARAM_INT = 1,
    PARAM_FLOAT = 2,
    PARAM_BOOL = 3,
    PARAM_STRING = 4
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
char *wire_read_str_dup(WireReader *r);

PgIpcClient *ipc_create(void);
void ipc_destroy(PgIpcClient *client);
bool ipc_connect_or_spawn(PgIpcClient *client);
bool ipc_rpc(PgIpcClient *client, uint8_t opcode, const WireWriter *body, WireFrame *out_resp);
void ipc_poll(PgIpcClient *client);
bool ipc_pop_event(PgIpcClient *client, WireFrame *out_evt);

#endif /* SAMP_PGSQL_WIRE_H */
