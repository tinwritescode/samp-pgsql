import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../src/logger.ts";
import { startDaemonServer } from "../src/server.ts";
import { PgFieldType } from "../src/types.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

describe("C shim wire.c <-> TypeScript daemon interop", () => {
  test("real compiled C client speaks binary protocol to TS daemon over Unix socket", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "samp-pgsql-c-"));
    const sockPath = path.join(tmpDir, "interop.sock");
    const harnessSrc = path.join(tmpDir, "harness.c");
    const harnessBin = path.join(tmpDir, "harness");

    const cCode = `
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wire.h"

int main(void) {
    PgIpcClient *c = ipc_create();
    assert(c != NULL);
    assert(ipc_connect_or_spawn(c));

    // 1. PING
    WireFrame resp;
    assert(ipc_rpc(c, OP_PING, NULL, &resp));
    WireReader r;
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_INT);
    (void)wire_read_u32(&r);
    assert(wire_read_u8(&r) == 1);
    assert(wire_read_i32(&r) == 1);
    free(resp.payload);

    // 2. FORMAT with %e and %d
    WireWriter fw;
    wire_writer_init(&fw);
    wire_write_u32(&fw, 1);
    wire_write_str(&fw, "SELECT * FROM users WHERE name = '%e' AND id = %d");
    wire_write_u16(&fw, 2);
    wire_write_u8(&fw, ARG_STRING);
    wire_write_str(&fw, "O'Brien");
    wire_write_u8(&fw, ARG_INT);
    wire_write_i32(&fw, 77);
    assert(ipc_rpc(c, OP_FORMAT, &fw, &resp));
    wire_writer_free(&fw);
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_STRING);
    (void)wire_read_u32(&r);
    assert(wire_read_u8(&r) == 1);
    char *formatted = wire_read_str_dup(&r);
    assert(formatted != NULL);
    assert(strcmp(formatted, "SELECT * FROM users WHERE name = 'O''Brien' AND id = 77") == 0);
    free(formatted);
    free(resp.payload);

    // 3. CONNECT + sync QUERY + CACHE_GET_VALUE_NAME
    WireWriter cw;
    wire_writer_init(&cw);
    wire_write_str(&cw, "127.0.0.1");
    wire_write_str(&cw, "pg");
    wire_write_str(&cw, "");
    wire_write_str(&cw, "db");
    wire_write_u32(&cw, 0);
    assert(ipc_rpc(c, OP_CONNECT, &cw, &resp));
    wire_writer_free(&cw);
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_INT);
    (void)wire_read_u32(&r);
    assert(wire_read_u8(&r) == 1);
    int32_t handle = wire_read_i32(&r);
    assert(handle == 1);
    free(resp.payload);

    WireWriter qw;
    wire_writer_init(&qw);
    wire_write_u32(&qw, (uint32_t)handle);
    wire_write_str(&qw, "SELECT greeting FROM demo");
    wire_write_u8(&qw, 1);
    assert(ipc_rpc(c, OP_QUERY, &qw, &resp));
    wire_writer_free(&qw);
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_INT);
    (void)wire_read_u32(&r);
    assert(wire_read_u8(&r) == 1);
    assert(wire_read_i32(&r) > 0);
    free(resp.payload);

    WireWriter gw;
    wire_writer_init(&gw);
    wire_write_u32(&gw, 0);
    wire_write_str(&gw, "greeting");
    assert(ipc_rpc(c, OP_CACHE_GET_VALUE_NAME, &gw, &resp));
    wire_writer_free(&gw);
    wire_reader_init(&r, resp.payload, resp.len);
    assert(wire_read_u8(&r) == OP_RES_STRING);
    (void)wire_read_u32(&r);
    assert(wire_read_u8(&r) == 1);
    char *val = wire_read_str_dup(&r);
    assert(val != NULL);
    assert(strcmp(val, "Xin chao PostgreSQL") == 0);
    free(val);
    free(resp.payload);

    ipc_destroy(c);
    puts("C_SHIM_INTEROP_OK");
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
      harnessSrc,
      "-o",
      harnessBin,
    ]);
    expect(cc.exitCode, cc.stderr.toString()).toBe(0);

    const server = await startDaemonServer({
      socketPath: sockPath,
      logger: createLogger("error"),
      backendFactory: () => ({
        async query() {
          return [
            {
              fields: [
                { name: "greeting", oid: 25, fieldType: PgFieldType.TEXT },
              ],
              rows: [["Xin chao PostgreSQL"]],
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
      expect(stdout.trim()).toBe("C_SHIM_INTEROP_OK");
    } finally {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
