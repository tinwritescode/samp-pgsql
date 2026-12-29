import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool, type PoolConfig, type QueryArrayResult } from "pg";
import { CacheStore } from "./cache-store.ts";
import {
  escapePgIdentifier,
  escapePgString,
  formatPgQuery,
} from "./formatter.ts";
import type { Logger } from "./logger.ts";
import {
  type AsyncEvent,
  type BatchId,
  type CallbackArg,
  DEFAULT_CONNECTION_OPTIONS,
  type HandleId,
  isBatchId,
  isHandleId,
  isolationLevelToSql,
  isOptionId,
  isRetryableTxSqlState,
  isTxId,
  mapOidToFieldType,
  type OptionId,
  type OptionValue,
  type PgConnectionOptions,
  type PgErrorInfo,
  PgOptionType,
  type QueryResultBundle,
  type ResultFieldMeta,
  type ResultSet,
  sqlstateToErrno,
  sslModeSchema,
  type TxId,
} from "./types.ts";

export interface PinnedTxClient {
  query(sql: string): Promise<readonly ResultSet[]>;
  release(destroy?: boolean): void;
}

export interface QueryBackend {
  query(sql: string): Promise<readonly ResultSet[]>;
  connect?(): Promise<PinnedTxClient>;
  ping(): Promise<void>;
  close(): Promise<void>;
  stats(): {
    readonly total: number;
    readonly idle: number;
    readonly waiting: number;
  };
}

export type BackendFactory = (config: {
  readonly connectionString?: string;
  readonly host?: string;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
  readonly options: PgConnectionOptions;
}) => QueryBackend;

function extractInsertId(
  command: string,
  rows: readonly (readonly (string | null)[])[],
): number {
  if (command.toUpperCase() !== "INSERT" || rows.length === 0) return 0;
  const firstCell = rows[0]?.[0];
  if (firstCell === null || firstCell === undefined) return 0;
  if (!/^-?\d+$/.test(firstCell.trim())) return 0;
  const parsed = Number.parseInt(firstCell.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed | 0 : 0;
}

function normalizePgResult(raw: QueryArrayResult<unknown[]>): ResultSet {
  const fields: ResultFieldMeta[] = (raw.fields ?? []).map((f) => ({
    name: f.name,
    oid: f.dataTypeID,
    fieldType: mapOidToFieldType(f.dataTypeID),
  }));

  const rows: (string | null)[][] = (raw.rows ?? []).map((row) =>
    row.map((cell) => {
      if (cell === null || cell === undefined) return null;
      if (typeof cell === "string") return cell;
      if (typeof cell === "boolean") return cell ? "1" : "0";
      if (cell instanceof Date) return cell.toISOString();
      if (Buffer.isBuffer(cell)) return `\\x${cell.toString("hex")}`;
      if (typeof cell === "object") return JSON.stringify(cell);
      return String(cell);
    }),
  );

  const affectedRows = raw.rowCount ?? 0;
  return {
    fields,
    rows,
    affectedRows,
    insertId: extractInsertId(raw.command ?? "", rows),
  };
}

function createPgPoolBackend(
  config: Parameters<BackendFactory>[0],
): QueryBackend {
  const sslConfig: PoolConfig["ssl"] =
    config.options.sslMode === "disable"
      ? false
      : config.options.sslMode === "verify-full"
        ? { rejectUnauthorized: true }
        : { rejectUnauthorized: false };

  const poolConfig: PoolConfig = {
    ...(config.connectionString
      ? { connectionString: config.connectionString }
      : {
          host: config.host ?? "127.0.0.1",
          port: config.options.port,
          user: config.user ?? "postgres",
          password: config.password ?? "",
          database: config.database ?? "postgres",
        }),
    max: config.options.poolSize,
    connectionTimeoutMillis: config.options.connectTimeoutMs,
    idleTimeoutMillis: config.options.idleTimeoutMs,
    statement_timeout: config.options.statementTimeoutMs,
    application_name: config.options.applicationName,
    ssl: sslConfig,
  };

  const pool = new Pool(poolConfig);

  // Prevent unhandled error events from crashing the daemon process.
  pool.on("error", () => {
    // Surfaced on next query via pg_errno / OnPgQueryError.
  });

  async function runArrayQuery(
    executor: {
      query<R extends unknown[]>(config: {
        text: string;
        rowMode: "array";
        types: { getTypeParser: () => (val: string) => string };
      }): Promise<QueryArrayResult<R> | QueryArrayResult<R>[]>;
    },
    sql: string,
  ): Promise<readonly ResultSet[]> {
    const raw = await executor.query<unknown[]>({
      text: sql,
      rowMode: "array",
      types: {
        getTypeParser: () => (val: string) => val,
      },
    });
    if (Array.isArray(raw)) {
      return raw.map((item) => normalizePgResult(item));
    }
    return [normalizePgResult(raw)];
  }

  return {
    async query(sql: string): Promise<readonly ResultSet[]> {
      return runArrayQuery(pool, sql);
    },
    async connect(): Promise<PinnedTxClient> {
      const client = await pool.connect();
      let released = false;
      return {
        query: (sql: string) => runArrayQuery(client, sql),
        release(destroy = false) {
          if (released) return;
          released = true;
          client.release(destroy ? new Error("tx rollback failed") : undefined);
        },
      };
    },
    async ping(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("SELECT 1");
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
    stats() {
      return {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      };
    },
  };
}

function extractPgError(error: unknown): PgErrorInfo {
  if (typeof error === "object" && error !== null) {
    const rec = error as Record<string, unknown>;
    const rawCode = typeof rec.code === "string" ? rec.code : "";
    const message =
      typeof rec.message === "string" ? rec.message : String(error);
    return {
      code: sqlstateToErrno(rawCode),
      sqlstate: rawCode || "08000",
      message,
    };
  }
  return {
    code: 1,
    sqlstate: "08000",
    message: String(error),
  };
}

export function parseIniFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith(";") ||
      trimmed.startsWith("[")
    ) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

interface HandleState {
  readonly id: HandleId;
  readonly backend: QueryBackend;
  readonly options: PgConnectionOptions;
  readonly createdAtMs: number;
  serialQueue: Promise<void>;
  unprocessedQueries: number;
  totalQueries: number;
  lastError: PgErrorInfo | null;
  closed: boolean;
}

const SAVEPOINT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const DEFAULT_BATCH_RETRY_BACKOFF_MS = 15;

interface TxState {
  readonly id: TxId;
  readonly handle: HandleState;
  readonly client: PinnedTxClient;
  serialQueue: Promise<void>;
  active: boolean;
  watchdog: ReturnType<typeof setTimeout> | null;
}

interface BatchState {
  readonly id: BatchId;
  readonly handleId: HandleId;
  readonly isolation: number;
  readonly readOnly: boolean;
  readonly maxRetries: number;
  readonly queries: string[];
}

export class PoolManager {
  private nextHandleId = 1;
  private nextOptionId = 1;
  private nextTxId = 1;
  private nextBatchId = 1;
  private readonly handles = new Map<HandleId, HandleState>();
  private readonly options = new Map<OptionId, PgConnectionOptions>();
  private readonly transactions = new Map<TxId, TxState>();
  private readonly batches = new Map<BatchId, BatchState>();
  readonly cache = new CacheStore();
  private readonly emitEvent: (event: AsyncEvent) => void;
  private readonly backendFactory: BackendFactory;
  private readonly logger: Logger;
  private readonly workDir: string;

  constructor(params: {
    readonly logger: Logger;
    readonly emitEvent: (event: AsyncEvent) => void;
    readonly backendFactory?: BackendFactory;
    readonly workDir?: string;
  }) {
    this.logger = params.logger;
    this.emitEvent = params.emitEvent;
    this.backendFactory = params.backendFactory ?? createPgPoolBackend;
    this.workDir = params.workDir ?? process.cwd();
  }

  initOptions(): OptionId {
    const id = this.nextOptionId;
    this.nextOptionId += 1;
    if (!isOptionId(id)) {
      throw new Error("option id space exhausted");
    }
    this.options.set(id, { ...DEFAULT_CONNECTION_OPTIONS });
    return id;
  }

  setOption(
    optionId: number,
    optionType: number,
    value: OptionValue,
  ): boolean {
    if (!isOptionId(optionId)) return false;
    const current = this.options.get(optionId);
    if (!current) return false;

    const intVal = value.kind === "int" ? value.value : Number(value.value);
    const strVal = value.kind === "string" ? value.value : String(value.value);

    switch (optionType) {
      case PgOptionType.AUTO_RECONNECT:
        this.options.set(optionId, { ...current, autoReconnect: intVal !== 0 });
        return true;
      case PgOptionType.POOL_SIZE:
        if (!Number.isInteger(intVal) || intVal < 1 || intVal > 100) {
          return false;
        }
        this.options.set(optionId, { ...current, poolSize: intVal });
        return true;
      case PgOptionType.SERVER_PORT:
        if (!Number.isInteger(intVal) || intVal < 1 || intVal > 65535) {
          return false;
        }
        this.options.set(optionId, { ...current, port: intVal });
        return true;
      case PgOptionType.SSL_MODE: {
        const parsed = sslModeSchema.safeParse(strVal.trim().toLowerCase());
        if (!parsed.success) return false;
        this.options.set(optionId, { ...current, sslMode: parsed.data });
        return true;
      }
      case PgOptionType.CONNECT_TIMEOUT_MS:
        if (!Number.isInteger(intVal) || intVal < 100) return false;
        this.options.set(optionId, { ...current, connectTimeoutMs: intVal });
        return true;
      case PgOptionType.IDLE_TIMEOUT_MS:
        if (!Number.isInteger(intVal) || intVal < 1000) return false;
        this.options.set(optionId, { ...current, idleTimeoutMs: intVal });
        return true;
      case PgOptionType.STATEMENT_TIMEOUT_MS:
        if (!Number.isInteger(intVal) || intVal < 0) return false;
        this.options.set(optionId, { ...current, statementTimeoutMs: intVal });
        return true;
      case PgOptionType.APPLICATION_NAME:
        this.options.set(optionId, { ...current, applicationName: strVal });
        return true;
      case PgOptionType.TX_TIMEOUT_MS:
        if (!Number.isInteger(intVal) || intVal < 0) return false;
        this.options.set(optionId, { ...current, txTimeoutMs: intVal });
        return true;
      default:
        return false;
    }
  }

  private resolveOptions(optionId: number): PgConnectionOptions {
    if (isOptionId(optionId)) {
      const found = this.options.get(optionId);
      if (found) return found;
    }
    return { ...DEFAULT_CONNECTION_OPTIONS };
  }

  private allocateHandle(
    backend: QueryBackend,
    options: PgConnectionOptions,
  ): HandleState {
    const id = this.nextHandleId;
    this.nextHandleId += 1;
    if (!isHandleId(id)) {
      throw new Error("handle id space exhausted");
    }
    const state: HandleState = {
      id,
      backend,
      options,
      createdAtMs: Date.now(),
      serialQueue: Promise.resolve(),
      unprocessedQueries: 0,
      totalQueries: 0,
      lastError: null,
      closed: false,
    };
    this.handles.set(id, state);
    return state;
  }

  async connect(params: {
    readonly host: string;
    readonly user: string;
    readonly password: string;
    readonly database: string;
    readonly optionId: number;
  }): Promise<number> {
    const opts = this.resolveOptions(params.optionId);
    const backend = this.backendFactory({
      host: params.host,
      user: params.user,
      password: params.password,
      database: params.database,
      options: opts,
    });
    const state = this.allocateHandle(backend, opts);
    try {
      await backend.ping();
      this.logger.info("pg_connected", {
        handleId: state.id,
        host: params.host,
        port: opts.port,
        database: params.database,
        poolSize: opts.poolSize,
      });
    } catch (error) {
      state.lastError = extractPgError(error);
      this.logger.error("pg_connect_failed", {
        handleId: state.id,
        error: state.lastError.message,
        sqlstate: state.lastError.sqlstate,
      });
    }
    return state.id;
  }

  async connectUri(uri: string, optionId: number): Promise<number> {
    const opts = this.resolveOptions(optionId);
    const backend = this.backendFactory({
      connectionString: uri,
      options: opts,
    });
    const state = this.allocateHandle(backend, opts);
    try {
      await backend.ping();
      this.logger.info("pg_connected_uri", {
        handleId: state.id,
        poolSize: opts.poolSize,
      });
    } catch (error) {
      state.lastError = extractPgError(error);
      this.logger.error("pg_connect_uri_failed", {
        handleId: state.id,
        error: state.lastError.message,
        sqlstate: state.lastError.sqlstate,
      });
    }
    return state.id;
  }

  async connectFile(filePath: string): Promise<number> {
    const resolved = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(this.workDir, filePath);
    const raw = await readFile(resolved, "utf8");
    const cfg = parseIniFile(raw);

    const optId = this.initOptions();
    if (cfg.pool_size) {
      this.setOption(optId, PgOptionType.POOL_SIZE, {
        kind: "int",
        value: Number.parseInt(cfg.pool_size, 10),
      });
    }
    if (cfg.port || cfg.server_port) {
      this.setOption(optId, PgOptionType.SERVER_PORT, {
        kind: "int",
        value: Number.parseInt(cfg.port ?? cfg.server_port ?? "5432", 10),
      });
    }
    if (cfg.ssl_mode || cfg.sslmode) {
      this.setOption(optId, PgOptionType.SSL_MODE, {
        kind: "string",
        value: cfg.ssl_mode ?? cfg.sslmode ?? "disable",
      });
    }
    if (cfg.application_name) {
      this.setOption(optId, PgOptionType.APPLICATION_NAME, {
        kind: "string",
        value: cfg.application_name,
      });
    }

    if (cfg.uri || cfg.url || cfg.database_url) {
      return this.connectUri(
        cfg.uri ?? cfg.url ?? cfg.database_url ?? "",
        optId,
      );
    }

    return this.connect({
      host: cfg.hostname ?? cfg.host ?? "127.0.0.1",
      user: cfg.username ?? cfg.user ?? "postgres",
      password: cfg.password ?? "",
      database: cfg.database ?? cfg.dbname ?? "postgres",
      optionId: optId,
    });
  }

  private getHandle(handleId: number): HandleState | null {
    if (!isHandleId(handleId)) return null;
    const state = this.handles.get(handleId);
    if (!state || state.closed) return null;
    return state;
  }

  async close(handleId: number): Promise<boolean> {
    const state = this.getHandle(handleId);
    if (!state) return false;
    state.closed = true;

    // Roll back any open transactions pinned to this handle before closing pool.
    const openTxIds = [...this.transactions.values()]
      .filter((tx) => tx.handle.id === state.id)
      .map((tx) => tx.id);
    await Promise.all(openTxIds.map((txId) => this.txRollback(txId)));

    await state.serialQueue.catch(() => {});
    await state.backend.close();
    this.handles.delete(state.id);
    this.logger.info("pg_closed", { handleId: state.id });
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.handles.keys()];
    await Promise.all(ids.map((id) => this.close(id)));
  }

  unprocessedQueries(handleId: number): number {
    const state = this.getHandle(handleId);
    return state ? state.unprocessedQueries : 0;
  }

  getErrno(handleId: number): number {
    const state = this.getHandle(handleId);
    return state?.lastError?.code ?? 0;
  }

  getError(handleId: number): string {
    const state = this.getHandle(handleId);
    return state?.lastError?.message ?? "";
  }

  getSqlState(handleId: number): string {
    const state = this.getHandle(handleId);
    return state?.lastError?.sqlstate ?? "";
  }

  getStat(handleId: number): string {
    const state = this.getHandle(handleId);
    if (!state) return "";
    const uptimeSec = Math.floor((Date.now() - state.createdAtMs) / 1000);
    const s = state.backend.stats();
    return `Uptime: ${uptimeSec}  Connections: ${s.total}  Idle: ${s.idle}  Waiting: ${s.waiting}  Queries: ${state.totalQueries}  Queued: ${state.unprocessedQueries}`;
  }

  escapeString(input: string): string {
    return escapePgString(input);
  }

  escapeIdentifier(input: string): string {
    return escapePgIdentifier(input);
  }

  format(template: string, args: readonly CallbackArg[]): string {
    return formatPgQuery(template, args);
  }

  private async runQueryInternal(
    state: HandleState,
    sql: string,
  ): Promise<QueryResultBundle> {
    const startNs = Bun.nanoseconds();
    const results = await state.backend.query(sql);
    const execTimeUs = Math.max(
      0,
      Math.floor((Bun.nanoseconds() - startNs) / 1000),
    );
    state.totalQueries += 1;
    state.lastError = null;
    return {
      query: sql,
      execTimeUs,
      results:
        results.length > 0
          ? results
          : [{ fields: [], rows: [], affectedRows: 0, insertId: 0 }],
    };
  }

  /**
   * Synchronous blocking query (`pg_query`), returns saved CacheId (or 0 if useCache=false / error).
   */
  async executeSyncQuery(params: {
    readonly handleId: number;
    readonly query: string;
    readonly useCache: boolean;
  }): Promise<number> {
    const state = this.getHandle(params.handleId);
    if (!state) return 0;

    try {
      const bundle = await this.runQueryInternal(state, params.query);
      if (!params.useCache) return 0;
      const cacheId = this.cache.create(bundle, true);
      this.cache.setActive(cacheId);
      return cacheId;
    } catch (error) {
      state.lastError = extractPgError(error);
      this.logger.warn("pg_sync_query_error", {
        handleId: state.id,
        sqlstate: state.lastError.sqlstate,
        error: state.lastError.message,
      });
      return 0;
    }
  }

  async executeSyncQueryFile(params: {
    readonly handleId: number;
    readonly filePath: string;
    readonly useCache: boolean;
  }): Promise<number> {
    const resolved = path.isAbsolute(params.filePath)
      ? params.filePath
      : path.resolve(this.workDir, params.filePath);
    const sql = await readFile(resolved, "utf8");
    return this.executeSyncQuery({
      handleId: params.handleId,
      query: sql,
      useCache: params.useCache,
    });
  }

  private async runAsyncWork(
    state: HandleState,
    params: {
      readonly amxId: number;
      readonly query: string;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    },
  ): Promise<void> {
    try {
      const bundle = await this.runQueryInternal(state, params.query);
      if (params.callback.length > 0) {
        const cacheId = this.cache.create(bundle, false);
        this.emitEvent({
          kind: "callback",
          amxId: params.amxId,
          cacheId,
          callback: params.callback,
          args: params.args,
        });
      }
    } catch (error) {
      const errInfo = extractPgError(error);
      state.lastError = errInfo;
      this.emitEvent({
        kind: "query_error",
        amxId: params.amxId,
        errorCode: errInfo.code,
        sqlstate: errInfo.sqlstate,
        error: errInfo.message,
        callback: params.callback,
        query: params.query,
        handleId: state.id,
      });
    } finally {
      state.unprocessedQueries = Math.max(0, state.unprocessedQueries - 1);
    }
  }

  /**
   * Threaded FIFO sequential query (`pg_tquery`): guarantees execution order per handle,
   * matching pBlueG's `mysql_tquery` contract.
   */
  enqueueTQuery(params: {
    readonly handleId: number;
    readonly amxId: number;
    readonly query: string;
    readonly callback: string;
    readonly args: readonly CallbackArg[];
  }): boolean {
    const state = this.getHandle(params.handleId);
    if (!state) return false;
    state.unprocessedQueries += 1;

    state.serialQueue = state.serialQueue
      .catch(() => {})
      .then(() => this.runAsyncWork(state, params));
    return true;
  }

  /**
   * Parallel pool query (`pg_pquery`): executes immediately against the connection pool,
   * matching pBlueG's `mysql_pquery` contract.
   */
  enqueuePQuery(params: {
    readonly handleId: number;
    readonly amxId: number;
    readonly query: string;
    readonly callback: string;
    readonly args: readonly CallbackArg[];
  }): boolean {
    const state = this.getHandle(params.handleId);
    if (!state) return false;
    state.unprocessedQueries += 1;

    void this.runAsyncWork(state, params);
    return true;
  }

  enqueueTQueryFile(params: {
    readonly handleId: number;
    readonly amxId: number;
    readonly filePath: string;
    readonly callback: string;
    readonly args: readonly CallbackArg[];
  }): boolean {
    const state = this.getHandle(params.handleId);
    if (!state) return false;
    state.unprocessedQueries += 1;

    const resolved = path.isAbsolute(params.filePath)
      ? params.filePath
      : path.resolve(this.workDir, params.filePath);

    state.serialQueue = state.serialQueue
      .catch(() => {})
      .then(async () => {
        try {
          const sql = await readFile(resolved, "utf8");
          await this.runAsyncWork(state, {
            amxId: params.amxId,
            query: sql,
            callback: params.callback,
            args: params.args,
          });
        } catch (error) {
          const errInfo = extractPgError(error);
          state.lastError = errInfo;
          this.emitEvent({
            kind: "query_error",
            amxId: params.amxId,
            errorCode: errInfo.code,
            sqlstate: errInfo.sqlstate,
            error: errInfo.message,
            callback: params.callback,
            query: `[file:${params.filePath}]`,
            handleId: state.id,
          });
          state.unprocessedQueries = Math.max(0, state.unprocessedQueries - 1);
        }
      });

    return true;
  }

  /* ==================== Interactive Transactions (PgTx) ==================== */

  private async acquirePinnedClient(
    state: HandleState,
  ): Promise<PinnedTxClient> {
    if (state.backend.connect) {
      return state.backend.connect();
    }
    return {
      query: (sql: string) => state.backend.query(sql),
      release: () => {},
    };
  }

  private buildBeginSql(isolation: number, readOnly: boolean): string {
    const mode = readOnly ? "READ ONLY" : "READ WRITE";
    return `BEGIN ISOLATION LEVEL ${isolationLevelToSql(isolation)} ${mode}`;
  }

  private clearTxWatchdog(tx: TxState): void {
    if (tx.watchdog !== null) {
      clearTimeout(tx.watchdog);
      tx.watchdog = null;
    }
  }

  private resetTxWatchdog(tx: TxState): void {
    this.clearTxWatchdog(tx);
    const timeoutMs = tx.handle.options.txTimeoutMs;
    if (timeoutMs <= 0 || !tx.active) return;
    tx.watchdog = setTimeout(() => {
      this.logger.warn("pg_tx_timeout_rollback", {
        txId: tx.id,
        handleId: tx.handle.id,
        timeoutMs,
      });
      void this.txRollback(tx.id);
    }, timeoutMs);
    tx.watchdog.unref?.();
  }

  private getActiveTx(txId: number): TxState | null {
    if (!isTxId(txId)) return null;
    const tx = this.transactions.get(txId);
    if (!tx || !tx.active) return null;
    return tx;
  }

  private async runClientQuery(
    tx: TxState,
    sql: string,
  ): Promise<QueryResultBundle> {
    const startNs = Bun.nanoseconds();
    const results = await tx.client.query(sql);
    const execTimeUs = Math.max(
      0,
      Math.floor((Bun.nanoseconds() - startNs) / 1000),
    );
    tx.handle.totalQueries += 1;
    tx.handle.lastError = null;
    return {
      query: sql,
      execTimeUs,
      results:
        results.length > 0
          ? results
          : [{ fields: [], rows: [], affectedRows: 0, insertId: 0 }],
    };
  }

  async beginTx(params: {
    readonly handleId: number;
    readonly isolation: number;
    readonly readOnly: boolean;
  }): Promise<number> {
    const state = this.getHandle(params.handleId);
    if (!state) return 0;

    let client: PinnedTxClient | null = null;
    try {
      client = await this.acquirePinnedClient(state);
      await client.query(this.buildBeginSql(params.isolation, params.readOnly));

      const rawId = this.nextTxId;
      this.nextTxId += 1;
      if (!isTxId(rawId)) {
        throw new Error("tx id space exhausted");
      }

      const tx: TxState = {
        id: rawId,
        handle: state,
        client,
        serialQueue: Promise.resolve(),
        active: true,
        watchdog: null,
      };
      this.transactions.set(rawId, tx);
      this.resetTxWatchdog(tx);
      return rawId;
    } catch (error) {
      if (client) client.release(true);
      state.lastError = extractPgError(error);
      this.logger.warn("pg_tx_begin_failed", {
        handleId: state.id,
        sqlstate: state.lastError.sqlstate,
        error: state.lastError.message,
      });
      return 0;
    }
  }

  txIsActive(txId: number): boolean {
    return this.getActiveTx(txId) !== null;
  }

  async txQuery(params: {
    readonly txId: number;
    readonly query: string;
    readonly useCache: boolean;
  }): Promise<number> {
    const tx = this.getActiveTx(params.txId);
    if (!tx) return 0;
    this.resetTxWatchdog(tx);

    // Wait for any previously queued async tx_tquery to preserve strict order.
    await tx.serialQueue.catch(() => {});
    if (!tx.active) return 0;

    try {
      const bundle = await this.runClientQuery(tx, params.query);
      this.resetTxWatchdog(tx);
      if (!params.useCache) return 0;
      const cacheId = this.cache.create(bundle, true);
      this.cache.setActive(cacheId);
      return cacheId;
    } catch (error) {
      tx.handle.lastError = extractPgError(error);
      this.logger.warn("pg_tx_sync_query_error", {
        txId: tx.id,
        sqlstate: tx.handle.lastError.sqlstate,
        error: tx.handle.lastError.message,
      });
      return 0;
    }
  }

  txTQuery(params: {
    readonly txId: number;
    readonly amxId: number;
    readonly query: string;
    readonly callback: string;
    readonly args: readonly CallbackArg[];
  }): boolean {
    const tx = this.getActiveTx(params.txId);
    if (!tx) return false;
    tx.handle.unprocessedQueries += 1;
    this.resetTxWatchdog(tx);

    tx.serialQueue = tx.serialQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (!tx.active) return;
          const bundle = await this.runClientQuery(tx, params.query);
          this.resetTxWatchdog(tx);
          if (params.callback.length > 0) {
            const cacheId = this.cache.create(bundle, false);
            this.emitEvent({
              kind: "callback",
              amxId: params.amxId,
              cacheId,
              callback: params.callback,
              args: params.args,
            });
          }
        } catch (error) {
          const errInfo = extractPgError(error);
          tx.handle.lastError = errInfo;
          this.emitEvent({
            kind: "query_error",
            amxId: params.amxId,
            errorCode: errInfo.code,
            sqlstate: errInfo.sqlstate,
            error: errInfo.message,
            callback: params.callback,
            query: params.query,
            handleId: tx.handle.id,
          });
        } finally {
          tx.handle.unprocessedQueries = Math.max(
            0,
            tx.handle.unprocessedQueries - 1,
          );
        }
      });

    return true;
  }

  private async runSavepointCommand(
    txId: number,
    verb: "SAVEPOINT" | "ROLLBACK TO SAVEPOINT" | "RELEASE SAVEPOINT",
    name: string,
  ): Promise<boolean> {
    const tx = this.getActiveTx(txId);
    if (!tx) return false;
    if (!SAVEPOINT_NAME_RE.test(name)) {
      tx.handle.lastError = {
        code: 1,
        sqlstate: "42602",
        message: `invalid savepoint identifier: ${name}`,
      };
      return false;
    }
    await tx.serialQueue.catch(() => {});
    if (!tx.active) return false;

    try {
      await tx.client.query(`${verb} ${name}`);
      tx.handle.lastError = null;
      this.resetTxWatchdog(tx);
      return true;
    } catch (error) {
      tx.handle.lastError = extractPgError(error);
      return false;
    }
  }

  txSavepoint(txId: number, name: string): Promise<boolean> {
    return this.runSavepointCommand(txId, "SAVEPOINT", name);
  }

  txRollbackTo(txId: number, name: string): Promise<boolean> {
    return this.runSavepointCommand(txId, "ROLLBACK TO SAVEPOINT", name);
  }

  txReleaseSavepoint(txId: number, name: string): Promise<boolean> {
    return this.runSavepointCommand(txId, "RELEASE SAVEPOINT", name);
  }

  async txCommit(params: {
    readonly txId: number;
    readonly amxId: number;
    readonly callback: string;
    readonly args: readonly CallbackArg[];
  }): Promise<boolean> {
    const tx = this.getActiveTx(params.txId);
    if (!tx) return false;

    const finalizeCommit = async (): Promise<boolean> => {
      if (!tx.active) return false;
      tx.active = false;
      this.clearTxWatchdog(tx);
      this.transactions.delete(tx.id);

      let destroyClient = false;
      try {
        const bundle = await this.runClientQuery(tx, "COMMIT");
        if (params.callback.length > 0) {
          const cacheId = this.cache.create(bundle, false);
          this.emitEvent({
            kind: "callback",
            amxId: params.amxId,
            cacheId,
            callback: params.callback,
            args: params.args,
          });
        }
        return true;
      } catch (error) {
        const errInfo = extractPgError(error);
        tx.handle.lastError = errInfo;
        try {
          await tx.client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
        if (params.callback.length > 0) {
          this.emitEvent({
            kind: "query_error",
            amxId: params.amxId,
            errorCode: errInfo.code,
            sqlstate: errInfo.sqlstate,
            error: errInfo.message,
            callback: params.callback,
            query: "COMMIT",
            handleId: tx.handle.id,
          });
        }
        return false;
      } finally {
        tx.client.release(destroyClient);
      }
    };

    if (params.callback.length > 0) {
      tx.handle.unprocessedQueries += 1;
      tx.serialQueue = tx.serialQueue
        .catch(() => {})
        .then(async () => {
          try {
            await finalizeCommit();
          } finally {
            tx.handle.unprocessedQueries = Math.max(
              0,
              tx.handle.unprocessedQueries - 1,
            );
          }
        });
      return true;
    }

    await tx.serialQueue.catch(() => {});
    return finalizeCommit();
  }

  async txRollback(txId: number): Promise<boolean> {
    const tx = this.getActiveTx(txId);
    if (!tx) return false;
    tx.active = false;
    this.clearTxWatchdog(tx);
    this.transactions.delete(tx.id);

    await tx.serialQueue.catch(() => {});

    let destroyClient = false;
    try {
      await tx.client.query("ROLLBACK");
      return true;
    } catch (error) {
      destroyClient = true;
      tx.handle.lastError = extractPgError(error);
      return false;
    } finally {
      tx.client.release(destroyClient);
    }
  }

  /* ==================== Atomic Retryable Batch (PgBatch) ==================== */

  batchCreate(params: {
    readonly handleId: number;
    readonly isolation: number;
    readonly readOnly: boolean;
    readonly maxRetries: number;
  }): number {
    const state = this.getHandle(params.handleId);
    if (!state) return 0;

    const rawId = this.nextBatchId;
    this.nextBatchId += 1;
    if (!isBatchId(rawId)) {
      throw new Error("batch id space exhausted");
    }

    const clampedRetries = Math.min(Math.max(Math.trunc(params.maxRetries), 1), 10);
    this.batches.set(rawId, {
      id: rawId,
      handleId: state.id,
      isolation: params.isolation,
      readOnly: params.readOnly,
      maxRetries: clampedRetries,
      queries: [],
    });
    return rawId;
  }

  batchAdd(batchId: number, query: string): number {
    if (!isBatchId(batchId)) return 0;
    const batch = this.batches.get(batchId);
    if (!batch) return 0;
    batch.queries.push(query);
    return batch.queries.length;
  }

  batchDiscard(batchId: number): boolean {
    if (!isBatchId(batchId)) return false;
    return this.batches.delete(batchId);
  }

  private async runBatchAttempts(
    state: HandleState,
    batch: BatchState,
  ): Promise<QueryResultBundle> {
    const startNs = Bun.nanoseconds();
    let lastError: unknown;

    for (let attempt = 0; attempt < batch.maxRetries; attempt += 1) {
      if (attempt > 0) {
        const backoffMs = DEFAULT_BATCH_RETRY_BACKOFF_MS * 2 ** (attempt - 1);
        await Bun.sleep(backoffMs);
      }

      const client = await this.acquirePinnedClient(state);
      let destroyClient = false;
      let begun = false;
      try {
        await client.query(this.buildBeginSql(batch.isolation, batch.readOnly));
        begun = true;

        const allResults: ResultSet[] = [];
        for (const sql of batch.queries) {
          const res = await client.query(sql);
          state.totalQueries += 1;
          if (res.length > 0) {
            allResults.push(...res);
          } else {
            allResults.push({
              fields: [],
              rows: [],
              affectedRows: 0,
              insertId: 0,
            });
          }
        }

        await client.query("COMMIT");
        begun = false;
        state.lastError = null;

        const execTimeUs = Math.max(
          0,
          Math.floor((Bun.nanoseconds() - startNs) / 1000),
        );
        return {
          query: batch.queries.join(";\n"),
          execTimeUs,
          results:
            allResults.length > 0
              ? allResults
              : [{ fields: [], rows: [], affectedRows: 0, insertId: 0 }],
        };
      } catch (error) {
        if (begun) {
          try {
            await client.query("ROLLBACK");
          } catch {
            destroyClient = true;
          }
        }
        const errInfo = extractPgError(error);
        state.lastError = errInfo;
        lastError = error;

        if (
          !isRetryableTxSqlState(errInfo.sqlstate) ||
          attempt + 1 >= batch.maxRetries
        ) {
          throw error;
        }

        this.logger.warn("pg_batch_retry", {
          handleId: state.id,
          attempt: attempt + 1,
          maxRetries: batch.maxRetries,
          sqlstate: errInfo.sqlstate,
        });
      } finally {
        client.release(destroyClient);
      }
    }

    throw lastError;
  }

  batchExec(params: {
    readonly batchId: number;
    readonly amxId: number;
    readonly callback: string;
    readonly args: readonly CallbackArg[];
  }): boolean {
    if (!isBatchId(params.batchId)) return false;
    const batch = this.batches.get(params.batchId);
    if (!batch) return false;
    const state = this.getHandle(batch.handleId);
    if (!state) return false;

    this.batches.delete(params.batchId);
    state.unprocessedQueries += 1;

    void (async () => {
      try {
        const bundle = await this.runBatchAttempts(state, batch);
        if (params.callback.length > 0) {
          const cacheId = this.cache.create(bundle, false);
          this.emitEvent({
            kind: "callback",
            amxId: params.amxId,
            cacheId,
            callback: params.callback,
            args: params.args,
          });
        }
      } catch (error) {
        const errInfo = extractPgError(error);
        state.lastError = errInfo;
        this.emitEvent({
          kind: "query_error",
          amxId: params.amxId,
          errorCode: errInfo.code,
          sqlstate: errInfo.sqlstate,
          error: errInfo.message,
          callback: params.callback,
          query: batch.queries.join(";\n"),
          handleId: state.id,
        });
      } finally {
        state.unprocessedQueries = Math.max(0, state.unprocessedQueries - 1);
      }
    })();

    return true;
  }

  async batchExecSync(batchId: number, useCache: boolean): Promise<number> {
    if (!isBatchId(batchId)) return 0;
    const batch = this.batches.get(batchId);
    if (!batch) return 0;
    const state = this.getHandle(batch.handleId);
    if (!state) return 0;

    this.batches.delete(batchId);

    try {
      const bundle = await this.runBatchAttempts(state, batch);
      if (!useCache) return 0;
      const cacheId = this.cache.create(bundle, true);
      this.cache.setActive(cacheId);
      return cacheId;
    } catch (error) {
      state.lastError = extractPgError(error);
      return 0;
    }
  }
}
