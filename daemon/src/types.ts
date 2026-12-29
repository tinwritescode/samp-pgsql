import { z } from "zod";

export type HandleId = number & { readonly __brand: "HandleId" };
export type OptionId = number & { readonly __brand: "OptionId" };
export type TxId = number & { readonly __brand: "TxId" };
export type BatchId = number & { readonly __brand: "BatchId" };
export type AmxId = number & { readonly __brand: "AmxId" };

export function isPositiveInt(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function isHandleId(value: number): value is HandleId {
  return isPositiveInt(value);
}

export function isOptionId(value: number): value is OptionId {
  return isPositiveInt(value);
}

export function isTxId(value: number): value is TxId {
  return isPositiveInt(value);
}

export function isBatchId(value: number): value is BatchId {
  return isPositiveInt(value);
}

export function isAmxId(value: number): value is AmxId {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

/** Matches E_PG_OPTION in include/a_pgsql.inc */
export const PgOptionType = {
  AUTO_RECONNECT: 0,
  POOL_SIZE: 1,
  SERVER_PORT: 2,
  SSL_MODE: 3,
  CONNECT_TIMEOUT_MS: 4,
  IDLE_TIMEOUT_MS: 5,
  STATEMENT_TIMEOUT_MS: 6,
  APPLICATION_NAME: 7,
  TX_TIMEOUT_MS: 8,
} as const;

export type PgOptionTypeValue =
  (typeof PgOptionType)[keyof typeof PgOptionType];

/** Matches E_PG_ISOLATION in include/a_pgsql.inc */
export const PgIsolationLevel = {
  READ_COMMITTED: 0,
  REPEATABLE_READ: 1,
  SERIALIZABLE: 2,
} as const;

export type PgIsolationLevelValue =
  (typeof PgIsolationLevel)[keyof typeof PgIsolationLevel];

export function isolationLevelToSql(level: number): string {
  switch (level) {
    case PgIsolationLevel.REPEATABLE_READ:
      return "REPEATABLE READ";
    case PgIsolationLevel.SERIALIZABLE:
      return "SERIALIZABLE";
    default:
      return "READ COMMITTED";
  }
}

/** PostgreSQL SQLSTATE codes safe to retry by re-running the entire transaction. */
export function isRetryableTxSqlState(sqlstate: string): boolean {
  const normalized = sqlstate.trim().toUpperCase();
  return normalized === "40001" || normalized === "40P01";
}

/** Matches E_PG_FIELD_TYPE in include/a_pgsql.inc */
export const PgFieldType = {
  INVALID: -1,
  BOOL: 0,
  INT2: 1,
  INT4: 2,
  INT8: 3,
  FLOAT4: 4,
  FLOAT8: 5,
  NUMERIC: 6,
  TEXT: 7,
  VARCHAR: 8,
  CHAR: 9,
  BYTEA: 10,
  DATE: 11,
  TIME: 12,
  TIMESTAMP: 13,
  TIMESTAMPTZ: 14,
  JSON: 15,
  JSONB: 16,
  UUID: 17,
  INET: 18,
  ARRAY: 19,
  UNKNOWN: 20,
} as const;

export type PgFieldTypeValue = (typeof PgFieldType)[keyof typeof PgFieldType];

export type QueryParam =
  | { readonly kind: "null" }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string };

export function unwrapQueryParams(
  params: readonly QueryParam[],
): (string | number | boolean | null)[] {
  return params.map((p) => {
    switch (p.kind) {
      case "null":
        return null;
      case "int":
      case "float":
      case "bool":
      case "string":
        return p.value;
      default: {
        const _exhaustive: never = p;
        return _exhaustive;
      }
    }
  });
}

export interface ParameterizedQuery {
  readonly sql: string;
  readonly params: readonly QueryParam[];
}

export type CallbackArg =
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "string"; readonly value: string };

export type OptionValue =
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "string"; readonly value: string };

export interface PgConnectionOptions {
  readonly port: number;
  readonly poolSize: number;
  readonly sslMode: "disable" | "prefer" | "require" | "verify-full";
  readonly connectTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly txTimeoutMs: number;
  readonly autoReconnect: boolean;
  readonly applicationName: string;
}

export const DEFAULT_CONNECTION_OPTIONS: PgConnectionOptions = {
  port: 5432,
  poolSize: 4,
  sslMode: "disable",
  connectTimeoutMs: 5_000,
  idleTimeoutMs: 30_000,
  statementTimeoutMs: 10_000,
  txTimeoutMs: 15_000,
  autoReconnect: true,
  applicationName: "samp-pgsql",
};

export const sslModeSchema = z.enum([
  "disable",
  "prefer",
  "require",
  "verify-full",
]);

export interface PgErrorInfo {
  readonly code: number;
  readonly sqlstate: string;
  readonly message: string;
}

export interface ResultFieldMeta {
  readonly name: string;
  readonly fieldType: PgFieldTypeValue;
}

export interface ResultSet {
  readonly fields: readonly ResultFieldMeta[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly affectedRows: number;
  readonly insertId: number;
}

export interface QueryResultBundle {
  readonly query: string;
  readonly execTimeUs: number;
  readonly results: readonly ResultSet[];
}

export type AsyncEvent =
  | {
      readonly kind: "callback";
      readonly amxId: number;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
      readonly bundle: QueryResultBundle;
    }
  | {
      readonly kind: "error";
      readonly amxId: number;
      readonly handleId: number;
      readonly errorCode: number;
      readonly sqlstate: string;
      readonly error: string;
      readonly callback: string;
      readonly query: string;
    };

export function mapOidToFieldType(oid: number): PgFieldTypeValue {
  switch (oid) {
    case 16:
      return PgFieldType.BOOL;
    case 21:
      return PgFieldType.INT2;
    case 23:
      return PgFieldType.INT4;
    case 20:
      return PgFieldType.INT8;
    case 700:
      return PgFieldType.FLOAT4;
    case 701:
      return PgFieldType.FLOAT8;
    case 1700:
      return PgFieldType.NUMERIC;
    case 25:
      return PgFieldType.TEXT;
    case 1043:
      return PgFieldType.VARCHAR;
    case 18:
    case 1042:
      return PgFieldType.CHAR;
    case 17:
      return PgFieldType.BYTEA;
    case 1082:
      return PgFieldType.DATE;
    case 1083:
    case 1266:
      return PgFieldType.TIME;
    case 1114:
      return PgFieldType.TIMESTAMP;
    case 1184:
      return PgFieldType.TIMESTAMPTZ;
    case 114:
      return PgFieldType.JSON;
    case 3802:
      return PgFieldType.JSONB;
    case 2950:
      return PgFieldType.UUID;
    case 869:
    case 650:
      return PgFieldType.INET;
    case 1000:
    case 1005:
    case 1007:
    case 1009:
    case 1015:
    case 1016:
    case 1021:
    case 1022:
      return PgFieldType.ARRAY;
    default:
      return PgFieldType.UNKNOWN;
  }
}

export function sqlstateToErrno(sqlstate: string): number {
  if (!sqlstate) return 1;
  const trimmed = sqlstate.trim().toUpperCase();
  if (/^\d{5}$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return parsed === 0 ? 1 : parsed;
  }
  let hash = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    hash = (hash * 36 + trimmed.charCodeAt(i)) & 0x7fffffff;
  }
  return hash === 0 ? 1 : hash;
}
