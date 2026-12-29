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

describe("PoolManager v2", () => {
  test("pg_exec_ordered preserves FIFO per queueKey while different keys run concurrently", async () => {
    const order: string[] = [];
    const events: AsyncEvent[] = [];

    const factory: BackendFactory = () => ({
      async query(sql: string, params): Promise<readonly ResultSet[]> {
        if (sql === "P1_SLOW") {
          await Bun.sleep(45);
        } else if (sql === "P1_FAST") {
          await Bun.sleep(5);
        } else if (sql === "P2_FAST") {
          await Bun.sleep(5);
        }
        order.push(`${sql}:${JSON.stringify(params ?? [])}`);
        return [
          {
            fields: [{ name: "q", fieldType: PgFieldType.TEXT }],
            rows: [[sql]],
            affectedRows: 1,
            insertId: 0,
          },
        ];
      },
      async ping() {},
      async close() {},
      stats: () => ({ total: 4, idle: 2, waiting: 0 }),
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

    // Player 1 queues two queries: P1_SLOW then P1_FAST -> must run in order.
    // Player 2 queues P2_FAST on a different key -> must NOT be blocked by Player 1!
    mgr.execOrdered({
      handleId: handle,
      amxId: 1,
      queueKey: "player:1",
      sql: "P1_SLOW",
      params: [{ kind: "int", value: 1 }],
      callback: "OnDone",
      args: [],
    });
    mgr.execOrdered({
      handleId: handle,
      amxId: 1,
      queueKey: "player:1",
      sql: "P1_FAST",
      params: [{ kind: "string", value: "O'Brien" }],
      callback: "OnDone",
      args: [],
    });
    mgr.execOrdered({
      handleId: handle,
      amxId: 1,
      queueKey: "player:2",
      sql: "P2_FAST",
      params: [{ kind: "bool", value: true }, { kind: "null" }],
      callback: "OnDone",
      args: [],
    });

    expect(mgr.unprocessedQueries(handle)).toBe(3);

    await Bun.sleep(100);

    // P2_FAST finishes first; P1_SLOW strictly precedes P1_FAST
    expect(order[0]).toBe("P2_FAST:[true,null]");
    expect(order[1]).toBe("P1_SLOW:[1]");
    expect(order[2]).toBe('P1_FAST:["O\'Brien"]');
    expect(mgr.unprocessedQueries(handle)).toBe(0);
    expect(events).toHaveLength(3);

    await mgr.close(handle);
  });

  test("pg_exec runs in parallel and emits error event with PostgreSQL SQLSTATE on failure", async () => {
    const events: AsyncEvent[] = [];
    const factory: BackendFactory = () => ({
      async query(): Promise<readonly ResultSet[]> {
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "users_pkey"'),
          { code: "23505" },
        );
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

    mgr.exec({
      handleId: handle,
      amxId: 7,
      sql: "INSERT INTO users(id) VALUES ($1)",
      params: [{ kind: "int", value: 1 }],
      callback: "OnCreate",
      args: [],
    });

    await Bun.sleep(20);
    expect(mgr.getErrno(handle)).toBe(23505);
    expect(mgr.getSqlState(handle)).toBe("23505");
    expect(mgr.getError(handle)).toContain("duplicate key");
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("error");

    await mgr.close(handle);
  });

  test("connectFile parses pgsql.ini including tx_timeout_ms", async () => {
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
          "tx_timeout_ms = 20000",
        ].join("\n"),
      );

      let capturedHost = "";
      let capturedPort = 0;
      let capturedPoolSize = 0;
      let capturedTxTimeout = 0;

      const mgr = new PoolManager({
        logger: createLogger("error"),
        emitEvent: () => {},
        workDir: tmpDir,
        backendFactory: (cfg) => {
          capturedHost = cfg.host ?? "";
          capturedPort = cfg.options.port;
          capturedPoolSize = cfg.options.poolSize;
          capturedTxTimeout = cfg.options.txTimeoutMs;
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
      expect(capturedTxTimeout).toBe(20000);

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
