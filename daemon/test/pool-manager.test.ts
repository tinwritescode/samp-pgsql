import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../src/logger.ts";
import {
  type BackendFactory,
  parseIniFile,
  PoolManager,
} from "../src/pool-manager.ts";
import {
  type AsyncEvent,
  PgFieldType,
  PgOptionType,
  type ResultSet,
} from "../src/types.ts";

describe("PoolManager", () => {
  test("pg_tquery preserves strict FIFO order while pg_pquery runs in parallel", async () => {
    const order: string[] = [];
    const events: AsyncEvent[] = [];

    const factory: BackendFactory = () => ({
      async query(sql: string): Promise<readonly ResultSet[]> {
        if (sql === "SLOW_1") {
          await Bun.sleep(35);
        } else if (sql === "FAST_2") {
          await Bun.sleep(5);
        }
        order.push(sql);
        return [
          {
            fields: [{ name: "q", oid: 25, fieldType: PgFieldType.TEXT }],
            rows: [[sql]],
            affectedRows: 1,
            insertId: 0,
          },
        ];
      },
      async ping() {},
      async close() {},
      stats: () => ({ total: 2, idle: 1, waiting: 0 }),
    });

    const mgr = new PoolManager({
      logger: createLogger("error"),
      emitEvent: (e) => events.push(e),
      backendFactory: factory,
    });

    const handle = await mgr.connect({
      host: "127.0.0.1",
      user: "pg",
      password: "",
      database: "test",
      optionId: 0,
    });

    // tquery: SLOW_1 must finish BEFORE FAST_2 starts
    mgr.enqueueTQuery({
      handleId: handle,
      amxId: 1,
      query: "SLOW_1",
      callback: "OnDone",
      args: [{ kind: "int", value: 1 }],
    });
    mgr.enqueueTQuery({
      handleId: handle,
      amxId: 1,
      query: "FAST_2",
      callback: "OnDone",
      args: [{ kind: "int", value: 2 }],
    });
    expect(mgr.unprocessedQueries(handle)).toBe(2);

    await Bun.sleep(80);
    expect(order).toEqual(["SLOW_1", "FAST_2"]);
    expect(mgr.unprocessedQueries(handle)).toBe(0);
    expect(events.length).toBe(2);

    // pquery: FAST_2 finishes before SLOW_1 because both execute concurrently
    order.length = 0;
    mgr.enqueuePQuery({
      handleId: handle,
      amxId: 1,
      query: "SLOW_1",
      callback: "OnDone",
      args: [],
    });
    mgr.enqueuePQuery({
      handleId: handle,
      amxId: 1,
      query: "FAST_2",
      callback: "OnDone",
      args: [],
    });

    await Bun.sleep(80);
    expect(order).toEqual(["FAST_2", "SLOW_1"]);

    await mgr.close(handle);
  });

  test("emits query_error with PostgreSQL SQLSTATE and updates pg_errno/pg_error", async () => {
    const events: AsyncEvent[] = [];
    const factory: BackendFactory = () => ({
      async query(): Promise<readonly ResultSet[]> {
        const err = Object.assign(
          new Error('duplicate key value violates unique constraint "users_pkey"'),
          { code: "23505" },
        );
        throw err;
      },
      async ping() {},
      async close() {},
      stats: () => ({ total: 1, idle: 1, waiting: 0 }),
    });

    const mgr = new PoolManager({
      logger: createLogger("error"),
      emitEvent: (e) => events.push(e),
      backendFactory: factory,
    });

    const handle = await mgr.connect({
      host: "127.0.0.1",
      user: "pg",
      password: "",
      database: "test",
      optionId: 0,
    });

    mgr.enqueueTQuery({
      handleId: handle,
      amxId: 7,
      query: "INSERT INTO users(id) VALUES (1)",
      callback: "OnCreate",
      args: [],
    });

    await Bun.sleep(20);
    expect(mgr.getErrno(handle)).toBe(23505);
    expect(mgr.getSqlState(handle)).toBe("23505");
    expect(mgr.getError(handle)).toContain("duplicate key");
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("query_error");

    await mgr.close(handle);
  });

  test("connectFile parses pgsql.ini and forwards options", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "samp-pgsql-ini-"));
    try {
      await writeFile(
        path.join(tmpDir, "pgsql.ini"),
        [
          "# PostgreSQL config",
          "hostname = 10.0.0.5",
          "port = 5433",
          "username = gameuser",
          "password = secret",
          "database = gtavlc",
          "pool_size = 6",
          "ssl_mode = require",
        ].join("\n"),
      );

      let capturedHost = "";
      let capturedPort = 0;
      let capturedPoolSize = 0;
      let capturedSsl = "";

      const mgr = new PoolManager({
        logger: createLogger("error"),
        emitEvent: () => {},
        workDir: tmpDir,
        backendFactory: (cfg) => {
          capturedHost = cfg.host ?? "";
          capturedPort = cfg.options.port;
          capturedPoolSize = cfg.options.poolSize;
          capturedSsl = cfg.options.sslMode;
          return {
            async query() {
              return [];
            },
            async ping() {},
            async close() {},
            stats: () => ({ total: 1, idle: 1, waiting: 0 }),
          };
        },
      });

      const handle = await mgr.connectFile("pgsql.ini");
      expect(handle).toBeGreaterThan(0);
      expect(capturedHost).toBe("10.0.0.5");
      expect(capturedPort).toBe(5433);
      expect(capturedPoolSize).toBe(6);
      expect(capturedSsl).toBe("require");

      const opt = mgr.initOptions();
      expect(
        mgr.setOption(opt, PgOptionType.POOL_SIZE, { kind: "int", value: 10 }),
      ).toBe(true);
      expect(
        mgr.setOption(opt, PgOptionType.POOL_SIZE, { kind: "int", value: 999 }),
      ).toBe(false);

      expect(parseIniFile('host="db.local"\n;comment\nport=5432')).toEqual({
        host: "db.local",
        port: "5432",
      });

      await mgr.close(handle);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
