import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../src/logger.ts";
import { startDaemonServer } from "../src/server.ts";
import { PgFieldType } from "../src/types.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

describe("C shim v2 (wire.c + stmt.c + result.c) <-> TypeScript daemon interop", () => {
  test("real compiled C shim builds parameterized PgStmt (0 IPC), executes sync query, and reads ResultStore locally (0 IPC)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "samp-pgsql-c2-"));
    const sockPath = path.join(tmpDir, "interop.sock");
    const harnessSrc = path.join(tmpDir, "harness.c");
    const harnessBin = path.join(tmpDir, "harness");

    const cCode = `
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wire.h"
#include "stmt.h"
#include "result.h"

int main(void) {
    PgIpcClient *c = ipc_create();
    assert(c != NULL);
    assert(ipc_connect_or_spawn(c));

    // 1. CONNECT
    WireWriter cw;
    wire_writer_init(&cw);
    wire_write_str(&cw, "127.0.0.1");
    wire_write_str(&cw, "pg");
    wire_write_str(&cw, "");
    wire_write_str(&cw, "db");
    wire_write_u32(&cw, 0);
    WireFrame resp;
    assert(ipc_rpc(c, OP_CONNECT, &cw, &resp));
    wire_writer_free(&cw);
    WireReader r;
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_INT);
    (void)wire_read_u32(&r);
    assert(wire_read_u8(&r) == 1);
    int32_t handle = wire_read_i32(&r);
    assert(handle == 1);
    free(resp.payload);

    // 2. Build parameterized PgStmt in local C RAM (0 IPC)
    uint32_t st = stmt_create((uint32_t)handle,
        "SELECT id, name, hp, vip, bio FROM players WHERE name = $1 AND active = $2");
    assert(st > 0);
    assert(stmt_bind_str(st, "O'Brien"));
    assert(stmt_bind_bool(st, true));
    assert(stmt_bind_null(st));

    WireWriter stmt_part;
    wire_writer_init(&stmt_part);
    uint32_t out_handle = 0;
    assert(stmt_write_and_consume(st, &stmt_part, &out_handle));
    assert(out_handle == 1);
    // Consumed stmt cannot be reused
    assert(!stmt_free(st));

    WireWriter qw;
    wire_writer_init(&qw);
    wire_write_u32(&qw, out_handle);
    for (size_t i = 0; i < stmt_part.len; i += 1) wire_write_u8(&qw, stmt_part.data[i]);
    wire_writer_free(&stmt_part);

    assert(ipc_rpc(c, OP_EXEC_SYNC, &qw, &resp));
    wire_writer_free(&qw);

    // 3. Decode inline ResultBundle into local C RAM (1 frame total!)
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_RESULT);
    (void)wire_read_u32(&r);
    uint32_t res_id = result_decode_and_store(&r, true);
    assert(res_id > 0);
    free(resp.payload);

    // 4. All reads happen locally in C RAM (0 IPC!)
    const PgResultSet *rs = result_active_set(res_id);
    assert(rs != NULL);
    assert(rs->row_count == 1);
    assert(rs->field_count == 5);
    assert(rs->insert_id == 0);

    int32_t col_id = result_find_col(rs, "id");
    int32_t col_name = result_find_col(rs, "name");
    int32_t col_hp = result_find_col(rs, "hp");
    int32_t col_vip = result_find_col(rs, "vip");
    int32_t col_bio = result_find_col(rs, "bio");

    bool found = false;
    assert(result_parse_int(result_cell_raw(rs, 0, col_id, &found), -1) == 77);
    assert(strcmp(result_cell_raw(rs, 0, col_name, &found), "O'Brien") == 0);
    assert(fabsf(result_parse_float(result_cell_raw(rs, 0, col_hp, &found), 0.0f) - 98.5f) < 0.01f);
    assert(result_parse_bool(result_cell_raw(rs, 0, col_vip, &found), false) == true);
    assert(result_is_null(rs, 0, col_bio) == true);
    // NULL fallback check
    assert(result_parse_int(result_cell_raw(rs, 0, col_bio, &found), 999) == 999);

    assert(result_free(res_id));
    assert(result_get(res_id) == NULL);

    stmt_free_all();
    result_free_all();
    ipc_destroy(c);
    puts("C_SHIM_V2_INTEROP_OK");
    return 0;
}
`;

    await writeFile(harnessSrc, cCode);

    const cc = Bun.spawnSync([
      "cc",
      "-std=c11",
      "-Wall",
      "-Wextra",
      `-I${path.join(REPO_ROOT, "shim/src")}`,
      path.join(REPO_ROOT, "shim/src/wire.c"),
      path.join(REPO_ROOT, "shim/src/stmt.c"),
      path.join(REPO_ROOT, "shim/src/result.c"),
      harnessSrc,
      "-o",
      harnessBin,
    ]);
    expect(cc.exitCode, cc.stderr.toString()).toBe(0);

    let capturedParams: readonly unknown[] = [];

    const server = await startDaemonServer({
      socketPath: sockPath,
      logger: createLogger("error"),
      backendFactory: () => ({
        async query(_sql, params) {
          capturedParams = params ?? [];
          return [
            {
              fields: [
                { name: "id", fieldType: PgFieldType.INT4 },
                { name: "name", fieldType: PgFieldType.VARCHAR },
                { name: "hp", fieldType: PgFieldType.FLOAT4 },
                { name: "vip", fieldType: PgFieldType.BOOL },
                { name: "bio", fieldType: PgFieldType.TEXT },
              ],
              rows: [["77", String(params?.[0] ?? ""), "98.5", "t", null]],
              affectedRows: 1,
              insertId: 0,
            },
          ];
        },
        async ping() {},
        async close() {},
        stats: () => ({ total: 1, idle: 1, waiting: 0 }),
      }),
    });

    try {
      const proc = Bun.spawn([harnessBin], {
        env: { ...process.env, PG_BRIDGE_SOCK: sockPath },
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe("C_SHIM_V2_INTEROP_OK");
      expect(capturedParams).toEqual(["O'Brien", true, null]);
    } finally {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
