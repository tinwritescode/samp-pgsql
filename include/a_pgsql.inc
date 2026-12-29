/**
 * SA-MP / open.mp PostgreSQL plugin (samp-pgsql) v0.1.0
 *
 * API inspired by pBlueG's SA-MP-MySQL R41, backed by a TypeScript (Bun)
 * daemon using `pg` and a thin C11 AMX shim.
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

enum E_PG_EXECTIME_UNIT
{
	PG_MILLISECONDS = 0,
	PG_MICROSECONDS = 1
};

#define PG_DEFAULT_HANDLE Pg:1
#define PG_INVALID_HANDLE Pg:0
#define PG_INVALID_CACHE PgCache:0
#define PG_INVALID_OPT PgOpt:0
#define PG_INVALID_TX PgTx:0
#define PG_INVALID_BATCH PgBatch:0


// Connection & Options
native PgOpt:pg_init_options();
native pg_set_option(PgOpt:option_id, E_PG_OPTION:type, {Float, _}:...);

native Pg:pg_connect(const host[], const user[], const password[], const database[], PgOpt:option_id = PG_INVALID_OPT);
native Pg:pg_connect_uri(const uri[], PgOpt:option_id = PG_INVALID_OPT);
native Pg:pg_connect_file(const file_name[] = "pgsql.ini");
native pg_close(Pg:handle = PG_DEFAULT_HANDLE);

native pg_unprocessed_queries(Pg:handle = PG_DEFAULT_HANDLE);
native pg_errno(Pg:handle = PG_DEFAULT_HANDLE);
native pg_error(destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);
native pg_sqlstate(destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);
native pg_stat(destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);


// Escaping & Formatting
// Specifiers: %e (escaped literal content), %q (escaped + single-quoted), %I (escaped identifier),
// %s (raw), %d/%i (int), %f/%.Nf (float), %x/%X (hex), %b (binary), %% (literal %)
native pg_escape_string(const source[], destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);
native pg_escape_identifier(const source[], destination[], max_len = sizeof(destination), Pg:handle = PG_DEFAULT_HANDLE);
native pg_format(Pg:handle, output[], max_len, const format[], {Pg, Float, _}:...);


// Queries
native pg_tquery(Pg:handle, const query[], const callback[] = "", const format[] = "", {Pg, Float, _}:...);
native pg_pquery(Pg:handle, const query[], const callback[] = "", const format[] = "", {Pg, Float, _}:...);
native PgCache:pg_query(Pg:handle, const query[], bool:use_cache = true);
native pg_tquery_file(Pg:handle, const file_path[], const callback[] = "", const format[] = "", {Pg, Float, _}:...);
native PgCache:pg_query_file(Pg:handle, const file_path[], bool:use_cache = false);


// Interactive Transactions (pinned PoolClient + Savepoints + idle-tx auto-rollback)
native PgTx:pg_tx_begin(Pg:handle = PG_DEFAULT_HANDLE, E_PG_ISOLATION:isolation = PG_ISO_READ_COMMITTED, bool:read_only = false);
native PgCache:pg_tx_query(PgTx:tx, const query[], bool:use_cache = true);
native pg_tx_tquery(PgTx:tx, const query[], const callback[] = "", const format[] = "", {Pg, PgTx, Float, _}:...);
native pg_tx_commit(PgTx:tx, const callback[] = "", const format[] = "", {Pg, PgTx, Float, _}:...);
native pg_tx_rollback(PgTx:tx);
native bool:pg_tx_is_active(PgTx:tx);
native pg_tx_savepoint(PgTx:tx, const name[]);
native pg_tx_rollback_to(PgTx:tx, const name[]);
native pg_tx_release_savepoint(PgTx:tx, const name[]);


// Atomic Retryable Batch Transactions (auto-retries deadlock 40P01 & serialization 40001)
native PgBatch:pg_batch_create(Pg:handle = PG_DEFAULT_HANDLE, E_PG_ISOLATION:isolation = PG_ISO_READ_COMMITTED, bool:read_only = false, max_retries = 3);
native pg_batch_add(PgBatch:batch, const query[]);
native pg_batch_exec(PgBatch:batch, const callback[] = "", const format[] = "", {Pg, PgBatch, Float, _}:...);
native PgCache:pg_batch_exec_sync(PgBatch:batch, bool:use_cache = true);
native pg_batch_discard(PgBatch:batch);


// Cache functions
native pg_cache_get_row_count(&destination);
native pg_cache_get_field_count(&destination);
native pg_cache_get_result_count(&destination);
native pg_cache_get_field_name(field_index, destination[], max_len = sizeof(destination));
native E_PG_FIELD_TYPE:pg_cache_get_field_type(field_index);
native pg_cache_set_result(result_index);

stock pg_cache_num_rows()
{
	new row_count;
	pg_cache_get_row_count(row_count);
	return row_count;
}

stock pg_cache_num_fields()
{
	new field_count;
	pg_cache_get_field_count(field_count);
	return field_count;
}

stock pg_cache_num_results()
{
	new result_count;
	pg_cache_get_result_count(result_count);
	return result_count;
}

// Overload macros (matching pBlueG R41 ergonomics: column index OR column name)
#define pg_cache_get_value(%1) (_:PGCGV0:PGCGV1:PGCGV2:pg_cache_get_ovrld_value(%1))
#define PGCGV0:PGCGV1:PGCGV2:pg_cache_get_ovrld_value(%1,"%2",%3) pg_cache_get_value_name(%1,#%2,%3)
#define PGCGV1:PGCGV2:pg_cache_get_ovrld_value(%1,%8string%9:%2,%3) pg_cache_get_value_name(%1,%2,%3)
#define PGCGV2:pg_cache_get_ovrld_value(%1,%2,%3) pg_cache_get_value_index(%1,%2,%3)

#define pg_cache_get_value_int(%1) (_:PGCGVI0:PGCGVI1:PGCGVI2:pg_cache_get_value_int_ovrld(%1))
#define PGCGVI0:PGCGVI1:PGCGVI2:pg_cache_get_value_int_ovrld(%1,"%2",%3) pg_cache_get_value_name_int(%1,#%2,%3)
#define PGCGVI1:PGCGVI2:pg_cache_get_value_int_ovrld(%1,%8string%9:%2,%3) pg_cache_get_value_name_int(%1,%2,%3)
#define PGCGVI2:pg_cache_get_value_int_ovrld(%1,%2,%3) pg_cache_get_value_index_int(%1,%2,%3)

#define pg_cache_get_value_float(%1) (_:PGCGVF0:PGCGVF1:PGCGVF2:pg_cache_get_value_float_ovrld(%1))
#define PGCGVF0:PGCGVF1:PGCGVF2:pg_cache_get_value_float_ovrld(%1,"%2",%3) pg_cache_get_value_name_float(%1,#%2,%3)
#define PGCGVF1:PGCGVF2:pg_cache_get_value_float_ovrld(%1,%8string%9:%2,%3) pg_cache_get_value_name_float(%1,%2,%3)
#define PGCGVF2:pg_cache_get_value_float_ovrld(%1,%2,%3) pg_cache_get_value_index_float(%1,%2,%3)

#define pg_cache_get_value_bool(%1) pg_cache_get_value_int(%1)

#define pg_cache_is_value_null(%1) (_:PGCIVN0:PGCIVN1:PGCIVN2:pg_cache_is_value_null_ovrld(%1))
#define PGCIVN0:PGCIVN1:PGCIVN2:pg_cache_is_value_null_ovrld(%1,"%2",%3) pg_cache_is_value_name_null(%1,#%2,%3)
#define PGCIVN1:PGCIVN2:pg_cache_is_value_null_ovrld(%1,%8string%9:%2,%3) pg_cache_is_value_name_null(%1,%2,%3)
#define PGCIVN2:pg_cache_is_value_null_ovrld(%1,%2,%3) pg_cache_is_value_index_null(%1,%2,%3)

native pg_cache_get_value_index(row_idx, column_idx, destination[], max_len = sizeof(destination));
native pg_cache_get_value_index_int(row_idx, column_idx, &destination);
native pg_cache_get_value_index_float(row_idx, column_idx, &Float:destination);
native pg_cache_get_value_index_bool(row_idx, column_idx, &bool:destination) = pg_cache_get_value_index_int;
native pg_cache_is_value_index_null(row_idx, column_idx, &bool:destination);

native pg_cache_get_value_name(row_idx, const column_name[], destination[], max_len = sizeof(destination));
native pg_cache_get_value_name_int(row_idx, const column_name[], &destination);
native pg_cache_get_value_name_float(row_idx, const column_name[], &Float:destination);
native pg_cache_get_value_name_bool(row_idx, const column_name[], &bool:destination) = pg_cache_get_value_name_int;
native pg_cache_is_value_name_null(row_idx, const column_name[], &bool:destination);

native PgCache:pg_cache_save();
native pg_cache_delete(PgCache:cache_id);
native pg_cache_set_active(PgCache:cache_id);
native pg_cache_unset_active();
native bool:pg_cache_is_any_active();
native bool:pg_cache_is_valid(PgCache:cache_id);

native pg_cache_affected_rows();
native pg_cache_insert_id();

native pg_cache_get_query_exec_time(E_PG_EXECTIME_UNIT:unit = PG_MICROSECONDS);
native pg_cache_get_query_string(destination[], max_len = sizeof(destination));


// Forward declarations
forward OnPgQueryError(errorid, const sqlstate[], const error[], const callback[], const query[], Pg:handle);
