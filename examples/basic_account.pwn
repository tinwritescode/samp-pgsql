#include <a_samp>
#include <a_pgsql>

new Pg:g_DB;

public OnGameModeInit()
{
    g_DB = pg_connect_file("pgsql.ini");
    if (g_DB == PG_INVALID_HANDLE || pg_errno(g_DB) != 0)
    {
        new err[128], sqlstate[8];
        pg_error(err, sizeof(err), g_DB);
        pg_sqlstate(sqlstate, sizeof(sqlstate), g_DB);
        printf("[PG] Connection failed (%s): %s", sqlstate, err);
        return 1;
    }

    pg_exec_raw(g_DB,
        "CREATE TABLE IF NOT EXISTS players (" \
        "  id SERIAL PRIMARY KEY," \
        "  name VARCHAR(24) UNIQUE NOT NULL," \
        "  cash INTEGER NOT NULL DEFAULT 500," \
        "  health REAL NOT NULL DEFAULT 100.0," \
        "  is_vip BOOLEAN NOT NULL DEFAULT FALSE," \
        "  bio TEXT" \
        ");"
    );
    return 1;
}

public OnGameModeExit()
{
    pg_close(g_DB);
    return 1;
}

public OnPlayerConnect(playerid)
{
    new name[MAX_PLAYER_NAME + 1], queueKey[24];
    GetPlayerName(playerid, name, sizeof(name));
    format(queueKey, sizeof(queueKey), "player:%d", playerid);

    // Parameterized statement ($1) + keyed FIFO queue per player (other players stay parallel!)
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
    if (!IsPlayerConnected(playerid)) return 1;

    if (pg_rows(res) > 0)
    {
        // One-line unpack (0 IPC roundtrips!)
        new id, cash, Float:hp, bool:isVip;
        pg_scan_cols(res, 0, "id:d, cash:d, health:f, is_vip:b", id, cash, hp, isVip);

        // Direct getter with fallback when column is NULL
        new bio[64];
        pg_str(res, 0, "bio", bio, sizeof(bio), "No bio");

        GivePlayerMoney(playerid, cash);
        SetPlayerHealth(playerid, hp);
        printf("[PG] Loaded #%d (cash=%d, hp=%.1f, vip=%d, bio=%s)", id, cash, hp, isVip, bio);
    }
    else
    {
        new name[MAX_PLAYER_NAME + 1], queueKey[24];
        GetPlayerName(playerid, name, sizeof(name));
        format(queueKey, sizeof(queueKey), "player:%d", playerid);

        new PgStmt:q = pg_stmt(g_DB,
            "INSERT INTO players (name, cash) VALUES ($1, $2) RETURNING id"
        );
        pg_bind_str(q, name);
        pg_bind_int(q, 500);
        pg_exec_ordered(q, queueKey, "OnAccountCreated", "d", playerid);
    }
    return 1;
}

forward OnAccountCreated(PgResult:res, playerid);
public OnAccountCreated(PgResult:res, playerid)
{
    printf("[PG] Created account #%d for playerid=%d", pg_insert_id(res), playerid);
    return 1;
}

public OnPgError(Pg:handle, errorid, const sqlstate[], const error[], const callback[], const query[])
{
    printf("[PG ERROR] handle=%d code=%d sqlstate=%s cb=%s err=%s | query=%s",
        _:handle, errorid, sqlstate, callback, error, query);
    return 1;
}
