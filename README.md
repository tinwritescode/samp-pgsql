# samp-pgsql

A modern **PostgreSQL** plugin for **SA-MP** and **open.mp**, powered by a **strict TypeScript (Bun) daemon** and a **zero-IPC C11 AMX shim** — designed from first principles to avoid legacy `a_mysql` pitfalls (no `tquery`/`pquery` jargon, no format string SQLi, no N+1 cache RPCs, no hidden global active cache).

## Architecture

```
┌────────────────────────────────────────┐     1 binary frame in / 1 out     ┌───────────────────────────────────┐
│  SA-MP / open.mp (32-bit)              │  ◄───── Unix Socket / Pipe ─────► │  samp-pgsql-daemon (TypeScript)   │
│  plugins/pgsql.so (.dll)               │       (auto-spawned by shim)      │  Bun standalone binary + pg.Pool  │
│  • 0-IPC PgStmt builder (RAM)          │                                   │  • Extended Query Protocol ($1..) │
│  • 0-IPC PgResult store (RAM, ~50ns)   │                                   │  • Keyed FIFO queues (no global   │
│  • pg_scan / pg_scan_cols / pg_int     │                                   │    bottleneck)                    │
│                                        │                                   │  • Pinned PgTx + Retryable Batch  │
└────────────────────────────────────────┘                                   └─────────────────┬─────────────────┘
                                                                                               │ TCP / TLS
                                                                                               ▼
                                                                                      PostgreSQL Server
```

## Key Improvements over Legacy SA-MP SQL Plugins

| Legacy `a_mysql` R41 | `samp-pgsql` v0.2 | Why it's better |
| --- | --- | --- |
| `mysql_format` (`'%e'`, buffer `[512]`) | `pg_stmt` + `pg_bind_*` (`$1, $2`) | True PostgreSQL parameterized binding — immune to SQL injection, supports real `NULL` & `bool` |
| `mysql_pquery` / `mysql_tquery` / `mysql_query` | `pg_exec` / `pg_exec_ordered(key)` / `pg_exec_sync` | Clear intent; **keyed FIFO queues** (`"player:42"`) keep one player's queries ordered without blocking other players |
| Global hidden active cache + N lines of `cache_get_value_name_*` | Explicit `PgResult:res` + `pg_scan` / `pg_scan_cols` + `pg_int(..., fallback)` | **0 IPC roundtrips** when reading rows/columns, 1-line row unpacking, direct return values with `NULL` fallbacks |
| Manual `BEGIN`/`COMMIT` on a shared pool | `PgTx` (pinned `PoolClient` + savepoints + idle timeout) & `PgBatch` | Guarantees single-connection isolation, auto-rollback on forgotten tx, and automatic retry on deadlock (`40P01`) & serialization failure (`40001`) |

## Quick Example

```pawn
public OnPlayerConnect(playerid)
{
    new name[MAX_PLAYER_NAME + 1], queueKey[24];
    GetPlayerName(playerid, name, sizeof(name));
    format(queueKey, sizeof(queueKey), "player:%d", playerid);

    new PgStmt:q = pg_stmt(g_DB,
        "SELECT id, cash, health, is_vip, bio FROM players WHERE name = $1 LIMIT 1"
    );
    pg_bind_str(q, name);
    pg_exec_ordered(q, queueKey, "OnAccountLoaded", "d", playerid);
    return 1;
}

forward OnAccountLoaded(PgResult:res, playerid);
public OnAccountLoaded(PgResult:res, playerid)
{
    if (pg_rows(res) == 0) return 1;

    new id, cash, Float:hp, bool:isVip;
    pg_scan_cols(res, 0, "id:d, cash:d, health:f, is_vip:b", id, cash, hp, isVip);

    new bio[64];
    pg_str(res, 0, "bio", bio, sizeof(bio), "No bio");
    return 1;
}
```

See [`examples/basic_account.pwn`](examples/basic_account.pwn) and [`examples/transactions.pwn`](examples/transactions.pwn) for complete examples.

## Build & Install

### 1. Build & test the TypeScript daemon
```bash
cd daemon
bun install
bun run typecheck
bun test
bun run build
```

This creates a self-contained binary at `dist/samp-pgsql-daemon` (no Node/Bun needed on the game server).

### 2. Build the 32-bit C11 shim (`pgsql.so` / `pgsql.dll`)

**Linux (32-bit for SA-MP / open.mp):**
```bash
cmake -S shim -B build-linux32 -DSAMP_BUILD_32BIT=ON
cmake --build build-linux32
```

**Windows (32-bit via MinGW-w64):**
```bash
i686-w64-mingw32-gcc -std=c11 -O2 -Wall -Wextra -shared \
  -o pgsql.dll shim/src/wire.c shim/src/stmt.c shim/src/result.c shim/src/plugin.c
```

### 3. Deploy
1. Put `pgsql.so` (or `pgsql.dll`) and `samp-pgsql-daemon` (or `.exe`) in `plugins/`.
2. Copy `include/a_pgsql.inc` into your Pawn compiler `include/` folder.
3. Add `pgsql.ini` to your server root (see `examples/pgsql.ini.example`).

### Dev mode (hot-reload TS daemon separately)
```bash
PG_BRIDGE_SOCK=/tmp/samp-pgsql-dev.sock bun run --cwd daemon dev
```
Start the server with `PG_BRIDGE_SOCK=/tmp/samp-pgsql-dev.sock` and the shim connects directly instead of spawning a child binary.

## License

MIT
