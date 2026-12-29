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
  type CallbackArg,
  DEFAULT_CONNECTION_OPTIONS,
  type HandleId,
  isHandleId,
  isOptionId,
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
} from "./types.ts";

export interface QueryBackend {
  query(sql: string): Promise<readonly ResultSet[]>;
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

  return {
    async query(sql: string): Promise<readonly ResultSet[]> {
      const raw = await pool.query<unknown[]>({
        text: sql,
        rowMode: "array",
        types: {
          getTypeParser: () => (val: string) => val,
        },
      });
      // pg returns an array of QueryArrayResult for multi-statement strings.
      if (Array.isArray(raw)) {
        return raw.map((item) =>
          normalizePgResult(item as QueryArrayResult<unknown[]>),
        );
      }
      return [normalizePgResult(raw)];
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

export class PoolManager {
  private nextHandleId = 1;
  private nextOptionId = 1;
  private readonly handles = new Map<HandleId, HandleState>();
  private readonly options = new Map<OptionId, PgConnectionOptions>();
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
}
