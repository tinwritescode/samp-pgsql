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

    pg_tquery(g_DB,
        "CREATE TABLE IF NOT EXISTS players (" \
        "  id SERIAL PRIMARY KEY," \
        "  name VARCHAR(24) UNIQUE NOT NULL," \
        "  cash INTEGER NOT NULL DEFAULT 500," \
        "  health REAL NOT NULL DEFAULT 100.0" \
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
    new name[MAX_PLAYER_NAME + 1], query[256];
    GetPlayerName(playerid, name, sizeof(name));

    pg_format(g_DB, query, sizeof(query),
        "SELECT id, cash, health FROM players WHERE name = '%e' LIMIT 1",
        name
    );
    pg_tquery(g_DB, query, "OnAccountLoaded", "d", playerid);
    return 1;
}

forward OnAccountLoaded(playerid);
public OnAccountLoaded(playerid)
{
    if (!IsPlayerConnected(playerid)) return 1;

    if (pg_cache_num_rows() > 0)
    {
        new id, cash, Float:hp;
        pg_cache_get_value_name_int(0, "id", id);
        pg_cache_get_value_name_int(0, "cash", cash);
        pg_cache_get_value_name_float(0, "health", hp);

        GivePlayerMoney(playerid, cash);
        SetPlayerHealth(playerid, hp);
        printf("[PG] Loaded account #%d (cash=%d, hp=%.1f)", id, cash, hp);
    }
    else
    {
        new name[MAX_PLAYER_NAME + 1], query[256];
        GetPlayerName(playerid, name, sizeof(name));

        // Use RETURNING id so pg_cache_insert_id() returns the new SERIAL id!
        pg_format(g_DB, query, sizeof(query),
            "INSERT INTO players (name) VALUES ('%e') RETURNING id",
            name
        );
        pg_tquery(g_DB, query, "OnAccountCreated", "d", playerid);
    }
    return 1;
}

forward OnAccountCreated(playerid);
public OnAccountCreated(playerid)
{
    printf("[PG] Created account #%d for playerid=%d", pg_cache_insert_id(), playerid);
    return 1;
}

public OnPgQueryError(errorid, const sqlstate[], const error[], const callback[], const query[], Pg:handle)
{
    printf("[PG ERROR] code=%d sqlstate=%s cb=%s err=%s | query=%s",
        errorid, sqlstate, callback, error, query);
    return 1;
}
