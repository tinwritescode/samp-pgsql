# samp-pgsql

A **PostgreSQL** plugin for **SA-MP** and **open.mp**, modeled after [pBlueG/SA-MP-MySQL](https://github.com/pBlueG/SA-MP-MySQL) R41 — built with a **strict TypeScript (Bun) daemon** and a **thin C11 AMX shim** so you never reinvent PostgreSQL drivers, connection pools, or TLS/SCRAM auth in C++.

## Architecture

```
┌──────────────────────────────┐     Length-prefixed binary IPC      ┌──────────────────────────────────┐
│  SA-MP / open.mp (32-bit)    │  ◄────── Unix Socket / Pipe ──────► │  samp-pgsql-daemon (TypeScript)  │
│  plugins/pgsql.so (.dll)     │        (auto-spawned by shim)       │  Bun standalone binary + pg.Pool │
│  ~40 KB thin C11 AMX shim    │                                     │  CacheStore, FIFO tquery, format │
└──────────────────────────────┘                                     └────────────────┬─────────────────┘
                                                                                      │ TCP / TLS
                                                                                      ▼
                                                                             PostgreSQL Server
```

### Why TypeScript Daemon + Thin C Shim?
- **Don't reinvent the wheel:** Uses battle-tested `pg` (`pg.Pool`) for PostgreSQL wire protocol, SCRAM-SHA-256, SSL/TLS, multi-statement results, and pooling — zero 32-bit `libpq.so` dependency hell.
- **Strong type safety:** Strict TypeScript (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, branded IDs, discriminated unions, Zod boundary validation).
- **Drop-in UX:** The thin C11 shim (`pgsql.so` / `pgsql.dll`) automatically spawns `plugins/samp-pgsql-daemon` on `Load()`, handles both sync (`pg_query`) and async (`pg_tquery` / `pg_pquery`) queries, and dispatches Pawn callbacks safely on the main thread in `ProcessTick()`.
- **Crash isolation:** Database pooling and result caching live outside the 32-bit SA-MP process memory space.

## pBlueG R41 → `samp-pgsql` Quick Mapping

| `a_mysql.inc` (R41) | `a_pgsql.inc` | Notes |
| --- | --- | --- |
| `mysql_connect` / `mysql_connect_file` | `pg_connect` / `pg_connect_file` / `pg_connect_uri` | Adds native Postgres URI support (`pgsql.ini` also supports `uri = ...`) |
| `mysql_init_options` / `mysql_set_option` | `pg_init_options` / `pg_set_option` | `PG_POOL_SIZE`, `PG_SERVER_PORT`, `PG_SSL_MODE`, timeouts, `PG_APPLICATION_NAME` |
| `mysql_tquery` | `pg_tquery` | Strict per-handle FIFO sequential queue |
| `mysql_pquery` | `pg_pquery` | Parallel execution across `pg.Pool` |
| `mysql_query` | `pg_query` | Synchronous blocking query returning a saved `PgCache` handle |
| `mysql_format` | `pg_format` | Supports `%e`, `%q` (quoted), `%I` (identifier), `%s`, `%d`, `%i`, `%f`, `%x`, `%X`, `%b` |
| `cache_num_rows` / `cache_get_value_*` | `pg_cache_num_rows` / `pg_cache_get_value_*` | Same overload macros for index & column name |
| `cache_insert_id` | `pg_cache_insert_id` | Automatically extracts the returned integer ID from `INSERT ... RETURNING id` |
| `OnQueryError` | `OnPgQueryError` | Includes PostgreSQL 5-char `sqlstate[]` (e.g. `"23505"`) |
| *(manual `BEGIN`/`COMMIT`)* | `pg_tx_begin` / `pg_tx_savepoint` / `pg_tx_commit` / `pg_tx_rollback` | Pinned `PoolClient` per transaction + idle-in-tx auto-rollback (`PG_TX_TIMEOUT_MS`) |
| *(N/A)* | `pg_batch_create` / `pg_batch_add` / `pg_batch_exec` | Atomic multi-statement transaction with automatic retry on deadlock (`40P01`) & serialization failure (`40001`) |

## Transactions

Two transaction styles are supported out of the box (see [`examples/transactions.pwn`](examples/transactions.pwn)):

1. **Atomic Retryable Batch (`PgBatch`)** — recommended for economy transfers & multi-step writes:
   - Automatically wraps all added statements in `BEGIN ISOLATION LEVEL ...` / `COMMIT` on a dedicated `PoolClient`.
   - Automatically rolls back and retries with exponential backoff on PostgreSQL deadlock (`40P01`) and serialization failure (`40001`).
   - Returns all statement outputs in one multi-result `PgCache` (`pg_cache_set_result(i)`).
2. **Interactive Pinned Transaction (`PgTx`)** — for branching logic in Pawn:
   - Pins a dedicated `PoolClient` until `pg_tx_commit` or `pg_tx_rollback`.
   - Supports `pg_tx_savepoint`, `pg_tx_rollback_to`, `pg_tx_release_savepoint` (essential in PostgreSQL to recover from an error inside a transaction).
   - Auto-rolls back and releases the connection if forgotten past `PG_TX_TIMEOUT_MS` (default `15000` ms).

## Quick Start

### 1. Build & test the TypeScript daemon
```bash
cd daemon
bun install
bun run typecheck
bun test
bun run build
```

This produces the standalone executable at `dist/samp-pgsql-daemon` (no Bun/Node runtime required on the target game server).

### 2. Build the 32-bit C shim (`pgsql.so` / `pgsql.dll`)

**Linux (32-bit for SA-MP / open.mp):**
```bash
cmake -S shim -B build-linux32 -DSAMP_BUILD_32BIT=ON
cmake --build build-linux32
```

**Windows (32-bit via MinGW-w64):**
```bash
i686-w64-mingw32-gcc -std=c11 -O2 -Wall -Wextra -shared \
  -o pgsql.dll shim/src/wire.c shim/src/plugin.c
```

### 3. Install on your server
1. Copy `pgsql.so` (or `pgsql.dll`) and `samp-pgsql-daemon` (or `.exe`) into `plugins/`.
2. Copy `include/a_pgsql.inc` into your Pawn compiler `include/` directory.
3. Add `pgsql.ini` to your server root (see `examples/pgsql.ini.example`).
4. See `examples/basic_account.pwn` for a complete Pawn example.

### Development mode (hot-reload TS without restarting the daemon manually)
Point the shim to a locally running daemon via environment variable:
```bash
PG_BRIDGE_SOCK=/tmp/samp-pgsql-dev.sock bun run --cwd daemon dev
```
Then start your SA-MP/open.mp server with `PG_BRIDGE_SOCK=/tmp/samp-pgsql-dev.sock` — the shim connects directly instead of spawning a child process.

## License

MIT
