import type { AsyncEvent, CallbackArg, OptionValue } from "./types.ts";

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export const Opcode = {
  // Connection & options
  PING: 0x01,
  INIT_OPTIONS: 0x02,
  SET_OPTION: 0x03,
  CONNECT: 0x04,
  CONNECT_URI: 0x05,
  CONNECT_FILE: 0x06,
  CLOSE: 0x07,
  UNPROCESSED_QUERIES: 0x08,
  ERRNO: 0x09,
  ERROR: 0x0a,
  SQLSTATE: 0x0b,
  STAT: 0x0c,

  // Escaping & formatting
  ESCAPE_STRING: 0x10,
  ESCAPE_IDENTIFIER: 0x11,
  FORMAT: 0x12,

  // Queries
  TQUERY: 0x20,
  PQUERY: 0x21,
  QUERY: 0x22,
  TQUERY_FILE: 0x23,
  QUERY_FILE: 0x24,

  // Cache
  CACHE_GET_ROW_COUNT: 0x30,
  CACHE_GET_FIELD_COUNT: 0x31,
  CACHE_GET_RESULT_COUNT: 0x32,
  CACHE_GET_FIELD_NAME: 0x33,
  CACHE_GET_FIELD_TYPE: 0x34,
  CACHE_SET_RESULT: 0x35,
  CACHE_GET_VALUE_INDEX: 0x36,
  CACHE_GET_VALUE_INDEX_INT: 0x37,
  CACHE_GET_VALUE_INDEX_FLOAT: 0x38,
  CACHE_IS_VALUE_INDEX_NULL: 0x39,
  CACHE_GET_VALUE_NAME: 0x3a,
  CACHE_GET_VALUE_NAME_INT: 0x3b,
  CACHE_GET_VALUE_NAME_FLOAT: 0x3c,
  CACHE_IS_VALUE_NAME_NULL: 0x3d,
  CACHE_SAVE: 0x3e,
  CACHE_DELETE: 0x3f,
  CACHE_SET_ACTIVE: 0x40,
  CACHE_UNSET_ACTIVE: 0x41,
  CACHE_IS_ANY_ACTIVE: 0x42,
  CACHE_IS_VALID: 0x43,
  CACHE_AFFECTED_ROWS: 0x44,
  CACHE_INSERT_ID: 0x45,
  CACHE_GET_EXEC_TIME: 0x46,
  CACHE_GET_QUERY_STRING: 0x47,
  CACHE_COMPLETE_CALLBACK: 0x48,

  // Transactions (pinned PoolClient + Savepoints)
  TX_BEGIN: 0x50,
  TX_QUERY: 0x51,
  TX_TQUERY: 0x52,
  TX_COMMIT: 0x53,
  TX_ROLLBACK: 0x54,
  TX_IS_ACTIVE: 0x55,
  TX_SAVEPOINT: 0x56,
  TX_ROLLBACK_TO: 0x57,
  TX_RELEASE_SAVEPOINT: 0x58,

  // Atomic retryable batch transactions
  BATCH_CREATE: 0x60,
  BATCH_ADD: 0x61,
  BATCH_EXEC: 0x62,
  BATCH_EXEC_SYNC: 0x63,
  BATCH_DISCARD: 0x64,

  // Responses
  RES_INT: 0x80,
  RES_FLOAT: 0x81,
  RES_STRING: 0x82,
  RES_ERROR: 0x83,

  // Async server-push events (requestId = 0)
  EVT_CALLBACK: 0xe0,
  EVT_QUERY_ERROR: 0xe1,
} as const;

export const ArgTag = {
  INT: 1,
  FLOAT: 2,
  STRING: 3,
} as const;

export type WireRequest =
  | { readonly kind: "ping" }
  | { readonly kind: "init_options" }
  | {
      readonly kind: "set_option";
      readonly optionId: number;
      readonly optionType: number;
      readonly value: OptionValue;
    }
  | {
      readonly kind: "connect";
      readonly host: string;
      readonly user: string;
      readonly password: string;
      readonly database: string;
      readonly optionId: number;
    }
  | {
      readonly kind: "connect_uri";
      readonly uri: string;
      readonly optionId: number;
    }
  | { readonly kind: "connect_file"; readonly filePath: string }
  | { readonly kind: "close"; readonly handleId: number }
  | { readonly kind: "unprocessed_queries"; readonly handleId: number }
  | { readonly kind: "errno"; readonly handleId: number }
  | { readonly kind: "error"; readonly handleId: number }
  | { readonly kind: "sqlstate"; readonly handleId: number }
  | { readonly kind: "stat"; readonly handleId: number }
  | {
      readonly kind: "escape_string";
      readonly handleId: number;
      readonly input: string;
    }
  | {
      readonly kind: "escape_identifier";
      readonly handleId: number;
      readonly input: string;
    }
  | {
      readonly kind: "format";
      readonly handleId: number;
      readonly template: string;
      readonly args: readonly CallbackArg[];
    }
  | {
      readonly kind: "tquery";
      readonly handleId: number;
      readonly amxId: number;
      readonly query: string;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    }
  | {
      readonly kind: "pquery";
      readonly handleId: number;
      readonly amxId: number;
      readonly query: string;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    }
  | {
      readonly kind: "query";
      readonly handleId: number;
      readonly query: string;
      readonly useCache: boolean;
    }
  | {
      readonly kind: "tquery_file";
      readonly handleId: number;
      readonly amxId: number;
      readonly filePath: string;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    }
  | {
      readonly kind: "query_file";
      readonly handleId: number;
      readonly filePath: string;
      readonly useCache: boolean;
    }
  | { readonly kind: "cache_get_row_count" }
  | { readonly kind: "cache_get_field_count" }
  | { readonly kind: "cache_get_result_count" }
  | { readonly kind: "cache_get_field_name"; readonly fieldIndex: number }
  | { readonly kind: "cache_get_field_type"; readonly fieldIndex: number }
  | { readonly kind: "cache_set_result"; readonly resultIndex: number }
  | {
      readonly kind: "cache_get_value_index";
      readonly rowIdx: number;
      readonly colIdx: number;
    }
  | {
      readonly kind: "cache_get_value_index_int";
      readonly rowIdx: number;
      readonly colIdx: number;
    }
  | {
      readonly kind: "cache_get_value_index_float";
      readonly rowIdx: number;
      readonly colIdx: number;
    }
  | {
      readonly kind: "cache_is_value_index_null";
      readonly rowIdx: number;
      readonly colIdx: number;
    }
  | {
      readonly kind: "cache_get_value_name";
      readonly rowIdx: number;
      readonly colName: string;
    }
  | {
      readonly kind: "cache_get_value_name_int";
      readonly rowIdx: number;
      readonly colName: string;
    }
  | {
      readonly kind: "cache_get_value_name_float";
      readonly rowIdx: number;
      readonly colName: string;
    }
  | {
      readonly kind: "cache_is_value_name_null";
      readonly rowIdx: number;
      readonly colName: string;
    }
  | { readonly kind: "cache_save" }
  | { readonly kind: "cache_delete"; readonly cacheId: number }
  | { readonly kind: "cache_set_active"; readonly cacheId: number }
  | { readonly kind: "cache_unset_active" }
  | { readonly kind: "cache_is_any_active" }
  | { readonly kind: "cache_is_valid"; readonly cacheId: number }
  | { readonly kind: "cache_affected_rows" }
  | { readonly kind: "cache_insert_id" }
  | { readonly kind: "cache_get_exec_time"; readonly unit: number }
  | { readonly kind: "cache_get_query_string" }
  | { readonly kind: "cache_complete_callback"; readonly cacheId: number }
  | {
      readonly kind: "tx_begin";
      readonly handleId: number;
      readonly isolation: number;
      readonly readOnly: boolean;
    }
  | {
      readonly kind: "tx_query";
      readonly txId: number;
      readonly query: string;
      readonly useCache: boolean;
    }
  | {
      readonly kind: "tx_tquery";
      readonly txId: number;
      readonly amxId: number;
      readonly query: string;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    }
  | {
      readonly kind: "tx_commit";
      readonly txId: number;
      readonly amxId: number;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    }
  | { readonly kind: "tx_rollback"; readonly txId: number }
  | { readonly kind: "tx_is_active"; readonly txId: number }
  | {
      readonly kind: "tx_savepoint";
      readonly txId: number;
      readonly name: string;
    }
  | {
      readonly kind: "tx_rollback_to";
      readonly txId: number;
      readonly name: string;
    }
  | {
      readonly kind: "tx_release_savepoint";
      readonly txId: number;
      readonly name: string;
    }
  | {
      readonly kind: "batch_create";
      readonly handleId: number;
      readonly isolation: number;
      readonly readOnly: boolean;
      readonly maxRetries: number;
    }
  | {
      readonly kind: "batch_add";
      readonly batchId: number;
      readonly query: string;
    }
  | {
      readonly kind: "batch_exec";
      readonly batchId: number;
      readonly amxId: number;
      readonly callback: string;
      readonly args: readonly CallbackArg[];
    }
  | {
      readonly kind: "batch_exec_sync";
      readonly batchId: number;
      readonly useCache: boolean;
    }
  | { readonly kind: "batch_discard"; readonly batchId: number };

export type WireResponse =
  | { readonly kind: "int"; readonly ok: boolean; readonly value: number }
  | { readonly kind: "float"; readonly ok: boolean; readonly value: number }
  | { readonly kind: "string"; readonly ok: boolean; readonly value: string }
  | { readonly kind: "error"; readonly code: number; readonly message: string };

export class WireReader {
  private offset = 0;

  constructor(private readonly buf: Buffer) {}

  private ensure(bytes: number): void {
    if (this.offset + bytes > this.buf.length) {
      throw new Error(
        `wire buffer truncated: need ${bytes} bytes at offset ${this.offset}/${this.buf.length}`,
      );
    }
  }

  readU8(): number {
    this.ensure(1);
    const val = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return val;
  }

  readU16(): number {
    this.ensure(2);
    const val = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return val;
  }

  readU32(): number {
    this.ensure(4);
    const val = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  readI32(): number {
    this.ensure(4);
    const val = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  readF32(): number {
    this.ensure(4);
    const val = this.buf.readFloatBE(this.offset);
    this.offset += 4;
    return val;
  }

  readString(): string {
    const len = this.readU32();
    if (len > MAX_FRAME_BYTES) {
      throw new Error(`string length ${len} exceeds limit`);
    }
    this.ensure(len);
    const str = this.buf.subarray(this.offset, this.offset + len).toString("utf8");
    this.offset += len;
    return str;
  }

  readArgs(): CallbackArg[] {
    const count = this.readU16();
    const args: CallbackArg[] = [];
    for (let i = 0; i < count; i += 1) {
      const tag = this.readU8();
      if (tag === ArgTag.INT) {
        args.push({ kind: "int", value: this.readI32() });
      } else if (tag === ArgTag.FLOAT) {
        args.push({ kind: "float", value: this.readF32() });
      } else if (tag === ArgTag.STRING) {
        args.push({ kind: "string", value: this.readString() });
      } else {
        throw new Error(`unknown arg tag: ${tag}`);
      }
    }
    return args;
  }
}

export class WireWriter {
  private readonly chunks: Buffer[] = [];
  private totalLength = 0;

  writeU8(value: number): this {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(value & 0xff, 0);
    this.chunks.push(b);
    this.totalLength += 1;
    return this;
  }

  writeU16(value: number): this {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(value & 0xffff, 0);
    this.chunks.push(b);
    this.totalLength += 2;
    return this;
  }

  writeU32(value: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(value >>> 0, 0);
    this.chunks.push(b);
    this.totalLength += 4;
    return this;
  }

  writeI32(value: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(value | 0, 0);
    this.chunks.push(b);
    this.totalLength += 4;
    return this;
  }

  writeF32(value: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatBE(value, 0);
    this.chunks.push(b);
    this.totalLength += 4;
    return this;
  }

  writeString(value: string): this {
    const bytes = Buffer.from(value, "utf8");
    this.writeU32(bytes.length);
    if (bytes.length > 0) {
      this.chunks.push(bytes);
      this.totalLength += bytes.length;
    }
    return this;
  }

  writeArgs(args: readonly CallbackArg[]): this {
    this.writeU16(args.length);
    for (const arg of args) {
      switch (arg.kind) {
        case "int":
          this.writeU8(ArgTag.INT).writeI32(arg.value);
          break;
        case "float":
          this.writeU8(ArgTag.FLOAT).writeF32(arg.value);
          break;
        case "string":
          this.writeU8(ArgTag.STRING).writeString(arg.value);
          break;
        default: {
          const _exhaustive: never = arg;
          return _exhaustive;
        }
      }
    }
    return this;
  }

  toFramedBuffer(): Buffer {
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(this.totalLength, 0);
    return Buffer.concat([header, ...this.chunks], 4 + this.totalLength);
  }
}

export interface DecodedRequestFrame {
  readonly requestId: number;
  readonly request: WireRequest;
}

export function decodeRequestPayload(payload: Buffer): DecodedRequestFrame {
  const r = new WireReader(payload);
  const opcode = r.readU8();
  const requestId = r.readU32();

  switch (opcode) {
    case Opcode.PING:
      return { requestId, request: { kind: "ping" } };
    case Opcode.INIT_OPTIONS:
      return { requestId, request: { kind: "init_options" } };
    case Opcode.SET_OPTION: {
      const optionId = r.readU32();
      const optionType = r.readU32();
      const valKind = r.readU8();
      const value: OptionValue =
        valKind === 2
          ? { kind: "string", value: r.readString() }
          : { kind: "int", value: r.readI32() };
      return {
        requestId,
        request: { kind: "set_option", optionId, optionType, value },
      };
    }
    case Opcode.CONNECT:
      return {
        requestId,
        request: {
          kind: "connect",
          host: r.readString(),
          user: r.readString(),
          password: r.readString(),
          database: r.readString(),
          optionId: r.readU32(),
        },
      };
    case Opcode.CONNECT_URI:
      return {
        requestId,
        request: {
          kind: "connect_uri",
          uri: r.readString(),
          optionId: r.readU32(),
        },
      };
    case Opcode.CONNECT_FILE:
      return {
        requestId,
        request: { kind: "connect_file", filePath: r.readString() },
      };
    case Opcode.CLOSE:
      return {
        requestId,
        request: { kind: "close", handleId: r.readU32() },
      };
    case Opcode.UNPROCESSED_QUERIES:
      return {
        requestId,
        request: { kind: "unprocessed_queries", handleId: r.readU32() },
      };
    case Opcode.ERRNO:
      return {
        requestId,
        request: { kind: "errno", handleId: r.readU32() },
      };
    case Opcode.ERROR:
      return {
        requestId,
        request: { kind: "error", handleId: r.readU32() },
      };
    case Opcode.SQLSTATE:
      return {
        requestId,
        request: { kind: "sqlstate", handleId: r.readU32() },
      };
    case Opcode.STAT:
      return {
        requestId,
        request: { kind: "stat", handleId: r.readU32() },
      };
    case Opcode.ESCAPE_STRING:
      return {
        requestId,
        request: {
          kind: "escape_string",
          handleId: r.readU32(),
          input: r.readString(),
        },
      };
    case Opcode.ESCAPE_IDENTIFIER:
      return {
        requestId,
        request: {
          kind: "escape_identifier",
          handleId: r.readU32(),
          input: r.readString(),
        },
      };
    case Opcode.FORMAT:
      return {
        requestId,
        request: {
          kind: "format",
          handleId: r.readU32(),
          template: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.TQUERY:
      return {
        requestId,
        request: {
          kind: "tquery",
          handleId: r.readU32(),
          amxId: r.readU32(),
          query: r.readString(),
          callback: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.PQUERY:
      return {
        requestId,
        request: {
          kind: "pquery",
          handleId: r.readU32(),
          amxId: r.readU32(),
          query: r.readString(),
          callback: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.QUERY:
      return {
        requestId,
        request: {
          kind: "query",
          handleId: r.readU32(),
          query: r.readString(),
          useCache: r.readU8() !== 0,
        },
      };
    case Opcode.TQUERY_FILE:
      return {
        requestId,
        request: {
          kind: "tquery_file",
          handleId: r.readU32(),
          amxId: r.readU32(),
          filePath: r.readString(),
          callback: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.QUERY_FILE:
      return {
        requestId,
        request: {
          kind: "query_file",
          handleId: r.readU32(),
          filePath: r.readString(),
          useCache: r.readU8() !== 0,
        },
      };
    case Opcode.CACHE_GET_ROW_COUNT:
      return { requestId, request: { kind: "cache_get_row_count" } };
    case Opcode.CACHE_GET_FIELD_COUNT:
      return { requestId, request: { kind: "cache_get_field_count" } };
    case Opcode.CACHE_GET_RESULT_COUNT:
      return { requestId, request: { kind: "cache_get_result_count" } };
    case Opcode.CACHE_GET_FIELD_NAME:
      return {
        requestId,
        request: { kind: "cache_get_field_name", fieldIndex: r.readU32() },
      };
    case Opcode.CACHE_GET_FIELD_TYPE:
      return {
        requestId,
        request: { kind: "cache_get_field_type", fieldIndex: r.readU32() },
      };
    case Opcode.CACHE_SET_RESULT:
      return {
        requestId,
        request: { kind: "cache_set_result", resultIndex: r.readU32() },
      };
    case Opcode.CACHE_GET_VALUE_INDEX:
      return {
        requestId,
        request: {
          kind: "cache_get_value_index",
          rowIdx: r.readU32(),
          colIdx: r.readU32(),
        },
      };
    case Opcode.CACHE_GET_VALUE_INDEX_INT:
      return {
        requestId,
        request: {
          kind: "cache_get_value_index_int",
          rowIdx: r.readU32(),
          colIdx: r.readU32(),
        },
      };
    case Opcode.CACHE_GET_VALUE_INDEX_FLOAT:
      return {
        requestId,
        request: {
          kind: "cache_get_value_index_float",
          rowIdx: r.readU32(),
          colIdx: r.readU32(),
        },
      };
    case Opcode.CACHE_IS_VALUE_INDEX_NULL:
      return {
        requestId,
        request: {
          kind: "cache_is_value_index_null",
          rowIdx: r.readU32(),
          colIdx: r.readU32(),
        },
      };
    case Opcode.CACHE_GET_VALUE_NAME:
      return {
        requestId,
        request: {
          kind: "cache_get_value_name",
          rowIdx: r.readU32(),
          colName: r.readString(),
        },
      };
    case Opcode.CACHE_GET_VALUE_NAME_INT:
      return {
        requestId,
        request: {
          kind: "cache_get_value_name_int",
          rowIdx: r.readU32(),
          colName: r.readString(),
        },
      };
    case Opcode.CACHE_GET_VALUE_NAME_FLOAT:
      return {
        requestId,
        request: {
          kind: "cache_get_value_name_float",
          rowIdx: r.readU32(),
          colName: r.readString(),
        },
      };
    case Opcode.CACHE_IS_VALUE_NAME_NULL:
      return {
        requestId,
        request: {
          kind: "cache_is_value_name_null",
          rowIdx: r.readU32(),
          colName: r.readString(),
        },
      };
    case Opcode.CACHE_SAVE:
      return { requestId, request: { kind: "cache_save" } };
    case Opcode.CACHE_DELETE:
      return {
        requestId,
        request: { kind: "cache_delete", cacheId: r.readU32() },
      };
    case Opcode.CACHE_SET_ACTIVE:
      return {
        requestId,
        request: { kind: "cache_set_active", cacheId: r.readU32() },
      };
    case Opcode.CACHE_UNSET_ACTIVE:
      return { requestId, request: { kind: "cache_unset_active" } };
    case Opcode.CACHE_IS_ANY_ACTIVE:
      return { requestId, request: { kind: "cache_is_any_active" } };
    case Opcode.CACHE_IS_VALID:
      return {
        requestId,
        request: { kind: "cache_is_valid", cacheId: r.readU32() },
      };
    case Opcode.CACHE_AFFECTED_ROWS:
      return { requestId, request: { kind: "cache_affected_rows" } };
    case Opcode.CACHE_INSERT_ID:
      return { requestId, request: { kind: "cache_insert_id" } };
    case Opcode.CACHE_GET_EXEC_TIME:
      return {
        requestId,
        request: { kind: "cache_get_exec_time", unit: r.readU32() },
      };
    case Opcode.CACHE_GET_QUERY_STRING:
      return { requestId, request: { kind: "cache_get_query_string" } };
    case Opcode.CACHE_COMPLETE_CALLBACK:
      return {
        requestId,
        request: { kind: "cache_complete_callback", cacheId: r.readU32() },
      };
    case Opcode.TX_BEGIN:
      return {
        requestId,
        request: {
          kind: "tx_begin",
          handleId: r.readU32(),
          isolation: r.readU32(),
          readOnly: r.readU8() !== 0,
        },
      };
    case Opcode.TX_QUERY:
      return {
        requestId,
        request: {
          kind: "tx_query",
          txId: r.readU32(),
          query: r.readString(),
          useCache: r.readU8() !== 0,
        },
      };
    case Opcode.TX_TQUERY:
      return {
        requestId,
        request: {
          kind: "tx_tquery",
          txId: r.readU32(),
          amxId: r.readU32(),
          query: r.readString(),
          callback: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.TX_COMMIT:
      return {
        requestId,
        request: {
          kind: "tx_commit",
          txId: r.readU32(),
          amxId: r.readU32(),
          callback: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.TX_ROLLBACK:
      return {
        requestId,
        request: { kind: "tx_rollback", txId: r.readU32() },
      };
    case Opcode.TX_IS_ACTIVE:
      return {
        requestId,
        request: { kind: "tx_is_active", txId: r.readU32() },
      };
    case Opcode.TX_SAVEPOINT:
      return {
        requestId,
        request: {
          kind: "tx_savepoint",
          txId: r.readU32(),
          name: r.readString(),
        },
      };
    case Opcode.TX_ROLLBACK_TO:
      return {
        requestId,
        request: {
          kind: "tx_rollback_to",
          txId: r.readU32(),
          name: r.readString(),
        },
      };
    case Opcode.TX_RELEASE_SAVEPOINT:
      return {
        requestId,
        request: {
          kind: "tx_release_savepoint",
          txId: r.readU32(),
          name: r.readString(),
        },
      };
    case Opcode.BATCH_CREATE:
      return {
        requestId,
        request: {
          kind: "batch_create",
          handleId: r.readU32(),
          isolation: r.readU32(),
          readOnly: r.readU8() !== 0,
          maxRetries: r.readU32(),
        },
      };
    case Opcode.BATCH_ADD:
      return {
        requestId,
        request: {
          kind: "batch_add",
          batchId: r.readU32(),
          query: r.readString(),
        },
      };
    case Opcode.BATCH_EXEC:
      return {
        requestId,
        request: {
          kind: "batch_exec",
          batchId: r.readU32(),
          amxId: r.readU32(),
          callback: r.readString(),
          args: r.readArgs(),
        },
      };
    case Opcode.BATCH_EXEC_SYNC:
      return {
        requestId,
        request: {
          kind: "batch_exec_sync",
          batchId: r.readU32(),
          useCache: r.readU8() !== 0,
        },
      };
    case Opcode.BATCH_DISCARD:
      return {
        requestId,
        request: { kind: "batch_discard", batchId: r.readU32() },
      };
    default:
      throw new Error(`unknown request opcode: 0x${opcode.toString(16)}`);
  }
}

export function encodeResponse(
  requestId: number,
  response: WireResponse,
): Buffer {
  const w = new WireWriter();
  switch (response.kind) {
    case "int":
      return w
        .writeU8(Opcode.RES_INT)
        .writeU32(requestId)
        .writeU8(response.ok ? 1 : 0)
        .writeI32(response.value)
        .toFramedBuffer();
    case "float":
      return w
        .writeU8(Opcode.RES_FLOAT)
        .writeU32(requestId)
        .writeU8(response.ok ? 1 : 0)
        .writeF32(response.value)
        .toFramedBuffer();
    case "string":
      return w
        .writeU8(Opcode.RES_STRING)
        .writeU32(requestId)
        .writeU8(response.ok ? 1 : 0)
        .writeString(response.value)
        .toFramedBuffer();
    case "error":
      return w
        .writeU8(Opcode.RES_ERROR)
        .writeU32(requestId)
        .writeI32(response.code)
        .writeString(response.message)
        .toFramedBuffer();
    default: {
      const _exhaustive: never = response;
      return _exhaustive;
    }
  }
}

export function encodeAsyncEvent(event: AsyncEvent): Buffer {
  const w = new WireWriter();
  switch (event.kind) {
    case "callback":
      return w
        .writeU8(Opcode.EVT_CALLBACK)
        .writeU32(0)
        .writeU32(event.amxId)
        .writeU32(event.cacheId)
        .writeString(event.callback)
        .writeArgs(event.args)
        .toFramedBuffer();
    case "query_error":
      return w
        .writeU8(Opcode.EVT_QUERY_ERROR)
        .writeU32(0)
        .writeU32(event.amxId)
        .writeI32(event.errorCode)
        .writeString(event.sqlstate)
        .writeString(event.error)
        .writeString(event.callback)
        .writeString(event.query)
        .writeU32(event.handleId)
        .toFramedBuffer();
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

/**
 * Incremental stream framer for TCP / Unix socket / Named Pipe chunks.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];

    while (this.buffer.length >= 4) {
      const payloadLen = this.buffer.readUInt32BE(0);
      if (payloadLen > MAX_FRAME_BYTES) {
        throw new Error(`frame exceeds max length: ${payloadLen}`);
      }
      if (this.buffer.length < 4 + payloadLen) {
        break;
      }
      frames.push(this.buffer.subarray(4, 4 + payloadLen));
      this.buffer = this.buffer.subarray(4 + payloadLen);
    }

    return frames;
  }
}
