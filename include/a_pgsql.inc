/**
 * samp-pgsql v0.2.0 — Modern PostgreSQL plugin for SA-MP / open.mp
 *
 * - True parameterized statements ($1, $2, ...) — zero SQL injection, no format buffers
 * - Clear execution semantics: pg_exec (async pool), pg_exec_ordered (keyed FIFO), pg_exec_sync (blocking)
 * - Explicit PgResult handles with 0-IPC local reads: pg_scan, pg_scan_cols, pg_int/pg_float/pg_bool/pg_str
 * - Pinned PgTx transactions (with savepoints & idle timeout) + atomic retryable PgBatch
 */

#if defined _pgsql_included
	#endinput
#endif
#define _pgsql_included


enum E_PG_OPTION
{
	PG_AUTO_RECONNECT = 0,
	PG_POOL_SIZE = 1,
	PG_SERVER_PORT = 2,
	PG_SSL_MODE = 3,
	PG_CONNECT_TIMEOUT_MS = 4,
	PG_IDLE_TIMEOUT_MS = 5,
	PG_STATEMENT_TIMEOUT_MS = 6,
	PG_APPLICATION_NAME = 7,
	PG_TX_TIMEOUT_MS = 8
};

enum E_PG_ISOLATION
{
	PG_ISO_READ_COMMITTED = 0,
	PG_ISO_REPEATABLE_READ = 1,
	PG_ISO_SERIALIZABLE = 2
};

enum E_PG_FIELD_TYPE
{
	PG_TYPE_INVALID = -1,
	PG_TYPE_BOOL = 0,
	PG_TYPE_INT2,
	PG_TYPE_INT4,
	PG_TYPE_INT8,
	PG_TYPE_FLOAT4,
	PG_TYPE_FLOAT8,
	PG_TYPE_NUMERIC,
	PG_TYPE_TEXT,
	PG_TYPE_VARCHAR,
	PG_TYPE_CHAR,
	PG_TYPE_BYTEA,
	PG_TYPE_DATE,
	PG_TYPE_TIME,
	PG_TYPE_TIMESTAMP,
	PG_TYPE_TIMESTAMPTZ,
	PG_TYPE_JSON,
	PG_TYPE_JSONB,
	PG_TYPE_UUID,
	PG_TYPE_INET,
	PG_TYPE_ARRAY,
	PG_TYPE_UNKNOWN
};

#define PG_DEFAULT_HANDLE Pg:1
#define PG_INVALID_HANDLE Pg:0
#define PG_INVALID_OPT    PgOpt:0
#define PG_INVALID_STMT   PgStmt:0
#define PG_INVALID_RESULT PgResult:0
#define PG_INVALID_TX     PgTx:0
#define PG_INVALID_BATCH  PgBatch:0


// ==================== Connection & Options ====================

native PgOpt:pg_init_options();
native pg_set_option(PgOpt:option_id, E_PG_OPTION:type, {Float, _}:...);

native Pg:pg_connect(const host[], const user[], const password[], const database[], PgOpt:option_id = PG_INVALID_OPT);
native Pg:pg_connect_uri(const uri[], PgOpt:option_id = PG_INVALID_OPT);
native Pg:pg_connect_file(const file_name[] = "pgsql.ini");
native pg_close(Pg:handle = PG_DEFAULT_HANDLE);

native pg_pending_queries(Pg:handle = PG_DEFAULT_HANDLE);
native pg_errno(Pg:handle = PG_DEFAULT_HANDLE);
native pg_error(destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);
native pg_sqlstate(destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);
native pg_stat(destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);


// ==================== Parameterized Statements (0-IPC builder) ====================

native PgStmt:pg_stmt(Pg:handle, const sql[]);
native pg_bind_int(PgStmt:stmt, value);
native pg_bind_float(PgStmt:stmt, Float:value);
native pg_bind_bool(PgStmt:stmt, bool:value);
native pg_bind_str(PgStmt:stmt, const value[]);
native pg_bind_null(PgStmt:stmt);
native pg_stmt_free(PgStmt:stmt);


// ==================== Execution ====================

// Default async execution across connection pool. Consumes `stmt`.
// Callback signature: forward OnDone(PgResult:res, ...);
native pg_exec(PgStmt:stmt, const callback[] = "", const format[] = "", {Pg, PgResult, PgTx, Float, bool, _}:...);

// Ordered async execution keyed by `queue_key` (e.g. "player:42"):
// same key runs strictly FIFO, different keys run concurrently across the pool. Consumes `stmt`.
native pg_exec_ordered(PgStmt:stmt, const queue_key[], const callback[] = "", const format[] = "", {Pg, PgResult, PgTx, Float, bool, _}:...);

// Blocking synchronous execution (intended for startup/init). Consumes `stmt`.
// Caller must free the returned PgResult with pg_result_free(res).
native PgResult:pg_exec_sync(PgStmt:stmt);

// Shorthand for static SQL without parameters
native pg_exec_raw(Pg:handle, const sql[], const callback[] = "", const format[] = "", {Pg, PgResult, PgTx, Float, bool, _}:...);
native PgResult:pg_exec_raw_sync(Pg:handle, const sql[]);


// ==================== Zero-IPC Result Readers ====================

native pg_rows(PgResult:res);
native pg_cols(PgResult:res);
native pg_results(PgResult:res);
native pg_select_result(PgResult:res, result_index);

native pg_affected(PgResult:res);
native pg_insert_id(PgResult:res);
native pg_exec_time_us(PgResult:res);
native pg_query_str(PgResult:res, destination[], max_len = sizeof(destination));

native pg_col_name(PgResult:res, col_index, destination[], max_len = sizeof(destination));
native E_PG_FIELD_TYPE:pg_col_type(PgResult:res, col_index);

native bool:pg_is_null(PgResult:res, row, const col_name[]);
native bool:pg_is_null_idx(PgResult:res, row, col_index);

// Direct value getters with NULL/missing fallback
native pg_int(PgResult:res, row, const col_name[], fallback = 0);
native pg_int_idx(PgResult:res, row, col_index, fallback = 0);
native Float:pg_float(PgResult:res, row, const col_name[], Float:fallback = 0.0);
native Float:pg_float_idx(PgResult:res, row, col_index, Float:fallback = 0.0);
native bool:pg_bool(PgResult:res, row, const col_name[], bool:fallback = false);
native bool:pg_bool_idx(PgResult:res, row, col_index, bool:fallback = false);
native bool:pg_str(PgResult:res, row, const col_name[], destination[], max_len = sizeof(destination), const fallback[] = "");
native bool:pg_str_idx(PgResult:res, row, col_index, destination[], max_len = sizeof(destination), const fallback[] = "");

// One-line row unpackers (0 IPC):
// - pg_scan(res, row, "ddfs[24]b", id, cash, hp, name, vip);  (use '_' to skip a column)
// - pg_scan_cols(res, row, "id:d, cash:d, health:f, name:s[24], vip:b", id, cash, hp, name, vip);
native pg_scan(PgResult:res, row, const spec[], {Float, bool, _}:...);
native pg_scan_cols(PgResult:res, row, const spec[], {Float, bool, _}:...);

// Result lifetime (async callback results auto-free after callback unless pg_result_keep is called)
native pg_result_keep(PgResult:res);
native pg_result_free(PgResult:res);
native bool:pg_result_is_valid(PgResult:res);


// ==================== Interactive Pinned Transactions (PgTx) ====================

native PgTx:pg_tx_begin(Pg:handle = PG_DEFAULT_HANDLE, E_PG_ISOLATION:isolation = PG_ISO_READ_COMMITTED, bool:read_only = false);
native pg_tx_exec(PgTx:tx, PgStmt:stmt, const callback[] = "", const format[] = "", {Pg, PgResult, PgTx, Float, bool, _}:...);
native PgResult:pg_tx_exec_sync(PgTx:tx, PgStmt:stmt);
native pg_tx_commit(PgTx:tx, const callback[] = "", const format[] = "", {Pg, PgResult, PgTx, Float, bool, _}:...);
native pg_tx_rollback(PgTx:tx);
native bool:pg_tx_is_active(PgTx:tx);
native pg_tx_savepoint(PgTx:tx, const name[]);
native pg_tx_rollback_to(PgTx:tx, const name[]);
native pg_tx_release_savepoint(PgTx:tx, const name[]);


// ==================== Atomic Retryable Batch Transactions (PgBatch) ====================

native PgBatch:pg_batch_create(Pg:handle = PG_DEFAULT_HANDLE, E_PG_ISOLATION:isolation = PG_ISO_READ_COMMITTED, bool:read_only = false, max_retries = 3);
native pg_batch_add(PgBatch:batch, PgStmt:stmt);
native pg_batch_add_raw(PgBatch:batch, const sql[]);
native pg_batch_exec(PgBatch:batch, const callback[] = "", const format[] = "", {Pg, PgResult, PgBatch, Float, bool, _}:...);
native PgResult:pg_batch_exec_sync(PgBatch:batch);
native pg_batch_discard(PgBatch:batch);


// ==================== Forward Declarations ====================

forward OnPgError(Pg:handle, errorid, const sqlstate[], const error[], const callback[], const query[]);
