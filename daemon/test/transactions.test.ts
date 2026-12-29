import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/logger.ts";
import {
  type BackendFactory,
  type PinnedTxClient,
  PoolManager,
} from "../src/pool-manager.ts";
import {
  type AsyncEvent,
  PgFieldType,
  PgIsolationLevel,
  PgOptionType,
  type ResultSet,
} from "../src/types.ts";

describe("Transactions v2 (PgTx & PgBatch with parameterized $1/$2)", () => {
  test("interactive PgTx pins one client, forwards params, supports savepoints, and releases on commit", async () => {
    const executed: Array<{
      readonly clientId: number;
      readonly sql: string;
      readonly params: readonly unknown[];
    }> = [];
    const released: Array<{ readonly clientId: number; readonly destroy: boolean }> = [];
    let nextClientId = 1;

    const factory: BackendFactory = () => ({
      async query(): Promise<readonly ResultSet[]> {
        throw new Error("pool.query must not be used during pinned PgTx");
      },
      async connect(): Promise<PinnedTxClient> {
        const clientId = nextClientId++;
        return {
          async query(sql, params): Promise<readonly ResultSet[]> {
            executed.push({ clientId, sql, params: params ?? [] });
            if (sql.startsWith("SELECT")) {
              return [
                {
                  fields: [{ name: "cash", fieldType: PgFieldType.INT4 }],
                  rows: [["1500"]],
                  affectedRows: 1,
                  insertId: 0,
                },
              ];
            }
            return [];
          },
          release(destroy = false) {
            released.push({ clientId, destroy });
          },
        };
      },
      async ping() {},
      async close() {},
      stats: () => ({ total: 1, idle: 0, waiting: 0 }),
    });

    const mgr = new PoolManager({
      logger: createLogger("error"),
      emitEvent: () => {},
      backendFactory: factory,
    });

    const handle = await mgr.connect({
      host: "127.0.0.1",
      user: "pg",
      password: "",
      database: "test",
      optionId: 0,
    });

    const tx = await mgr.beginTx({
      handleId: handle,
      isolation: PgIsolationLevel.REPEATABLE_READ,
      readOnly: false,
    });
    expect(tx).toBeGreaterThan(0);
    expect(mgr.txIsActive(tx)).toBe(true);

    const bundle = await mgr.txExecSync({
      txId: tx,
      sql: "SELECT cash FROM players WHERE id = $1 FOR UPDATE",
      params: [{ kind: "int", value: 42 }],
    });
    expect(bundle?.results[0]?.rows[0]?.[0]).toBe("1500");

    expect(await mgr.txSavepoint(tx, "sp_bonus")).toBe(true);
    expect(await mgr.txSavepoint(tx, "sp; DROP TABLE players")).toBe(false);
    expect(mgr.getSqlState(handle)).toBe("42602");

    expect(await mgr.txRollbackTo(tx, "sp_bonus")).toBe(true);
    expect(await mgr.txReleaseSavepoint(tx, "sp_bonus")).toBe(true);

    expect(
      await mgr.txCommit({ txId: tx, amxId: 1, callback: "", args: [] }),
    ).toBe(true);
    expect(mgr.txIsActive(tx)).toBe(false);

    expect(executed.map((e) => e.clientId)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(executed[1]?.params).toEqual([42]);
    expect(released).toEqual([{ clientId: 1, destroy: false }]);

    await mgr.close(handle);
  });

  test("idle PgTx auto-rolls back and releases pinned client after TX_TIMEOUT_MS", async () => {
    const ops: string[] = [];
    let released = false;

    const mgr = new PoolManager({
      logger: createLogger("error"),
      emitEvent: () => {},
      backendFactory: () => ({
        async query() {
          return [];
        },
        async connect(): Promise<PinnedTxClient> {
          return {
            async query(sql: string) {
              ops.push(sql);
              return [];
            },
            release() {
              released = true;
            },
          };
        },
        async ping() {},
        async close() {},
        stats: () => ({ total: 1, idle: 0, waiting: 0 }),
      }),
    });

    const opt = mgr.initOptions();
    mgr.setOption(opt, PgOptionType.TX_TIMEOUT_MS, { kind: "int", value: 40 });
    const handle = await mgr.connect({
      host: "127.0.0.1",
      user: "pg",
      password: "",
      database: "test",
      optionId: opt,
    });

    const tx = await mgr.beginTx({
      handleId: handle,
      isolation: PgIsolationLevel.READ_COMMITTED,
      readOnly: false,
    });
    expect(mgr.txIsActive(tx)).toBe(true);

    await Bun.sleep(90);
    expect(mgr.txIsActive(tx)).toBe(false);
    expect(released).toBe(true);
    expect(ops).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE",
      "ROLLBACK",
    ]);

    await mgr.close(handle);
  });

  test("PgBatch forwards bound params, retries 40P01 & 40001, and delivers multi-result bundle in callback", async () => {
    const events: AsyncEvent[] = [];
    let attempt = 0;
    const seenParams: Array<readonly unknown[]> = [];

    const mgr = new PoolManager({
      logger: createLogger("error"),
      emitEvent: (e) => events.push(e),
      backendFactory: () => ({
        async query() {
          return [];
        },
        async connect(): Promise<PinnedTxClient> {
          const curAttempt = ++attempt;
          return {
            async query(sql, params): Promise<readonly ResultSet[]> {
              if (params && params.length > 0) seenParams.push(params);
              if (curAttempt === 1 && sql.startsWith("UPDATE a")) {
                throw Object.assign(new Error("deadlock detected"), {
                  code: "40P01",
                });
              }
              if (curAttempt === 2 && sql === "COMMIT") {
                throw Object.assign(new Error("serialization failure"), {
                  code: "40001",
                });
              }
              if (sql.startsWith("UPDATE a")) {
                return [
                  {
                    fields: [{ name: "cash", fieldType: PgFieldType.INT4 }],
                    rows: [["400"]],
                    affectedRows: 1,
                    insertId: 0,
                  },
                ];
              }
              if (sql.startsWith("INSERT")) {
                return [
                  {
                    fields: [{ name: "id", fieldType: PgFieldType.INT4 }],
                    rows: [["88"]],
                    affectedRows: 1,
                    insertId: 88,
                  },
                ];
              }
              return [];
            },
            release() {},
          };
        },
        async ping() {},
        async close() {},
        stats: () => ({ total: 1, idle: 1, waiting: 0 }),
      }),
    });

    const handle = await mgr.connect({
      host: "127.0.0.1",
      user: "pg",
      password: "",
      database: "test",
      optionId: 0,
    });

    const batch = mgr.batchCreate({
      handleId: handle,
      isolation: PgIsolationLevel.SERIALIZABLE,
      readOnly: false,
      maxRetries: 3,
    });
    expect(
      mgr.batchAdd(batch, "UPDATE a SET cash = cash - $1 WHERE id = $2 RETURNING cash", [
        { kind: "int", value: 100 },
        { kind: "int", value: 1 },
      ]),
    ).toBe(1);
    expect(
      mgr.batchAdd(batch, "INSERT INTO log(note) VALUES ($1) RETURNING id", [
        { kind: "string", value: "transfer" },
      ]),
    ).toBe(2);

    expect(
      mgr.batchExec({
        batchId: batch,
        amxId: 5,
        callback: "OnTransferDone",
        args: [{ kind: "int", value: 9 }],
      }),
    ).toBe(true);

    for (let i = 0; i < 40 && events.length === 0; i += 1) {
      await Bun.sleep(10);
    }

    expect(attempt).toBe(3);
    expect(events).toHaveLength(1);
    const evt = events[0];
    expect(evt?.kind).toBe("callback");
    if (evt?.kind === "callback") {
      expect(evt.bundle.results).toHaveLength(2);
      expect(evt.bundle.results[0]?.rows[0]?.[0]).toBe("400");
      expect(evt.bundle.results[1]?.insertId).toBe(88);
    }
    expect(seenParams).toContainEqual([100, 1]);
    expect(seenParams).toContainEqual(["transfer"]);

    await mgr.close(handle);
  });

  test("PgBatch does NOT retry non-retryable constraint violation (23505)", async () => {
    const events: AsyncEvent[] = [];
    let attempts = 0;

    const mgr = new PoolManager({
      logger: createLogger("error"),
      emitEvent: (e) => events.push(e),
      backendFactory: () => ({
        async query() {
          return [];
        },
        async connect(): Promise<PinnedTxClient> {
          attempts += 1;
          return {
            async query(sql: string) {
              if (sql.startsWith("INSERT")) {
                throw Object.assign(new Error("unique violation"), {
                  code: "23505",
                });
              }
              return [];
            },
            release() {},
          };
        },
        async ping() {},
        async close() {},
        stats: () => ({ total: 1, idle: 1, waiting: 0 }),
      }),
    });

    const handle = await mgr.connect({
      host: "127.0.0.1",
      user: "pg",
      password: "",
      database: "test",
      optionId: 0,
    });

    const batch = mgr.batchCreate({
      handleId: handle,
      isolation: PgIsolationLevel.READ_COMMITTED,
      readOnly: false,
      maxRetries: 3,
    });
    mgr.batchAdd(batch, "INSERT INTO users(id) VALUES ($1)", [
      { kind: "int", value: 1 },
    ]);
    mgr.batchExec({ batchId: batch, amxId: 1, callback: "OnFail", args: [] });

    for (let i = 0; i < 20 && events.length === 0; i += 1) {
      await Bun.sleep(10);
    }

    expect(attempts).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("error");

    await mgr.close(handle);
  });
});
