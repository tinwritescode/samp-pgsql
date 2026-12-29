#include <a_samp>
#include <a_pgsql>

new Pg:g_DB;

// Example 1: Atomic Retryable Batch Transaction (recommended for economy transfers)
// Automatically retries PostgreSQL deadlock (40P01) and serialization failure (40001),
// guarantees COMMIT/ROLLBACK + connection release, and returns multi-result PgCache.
stock TransferMoneyAtomic(fromDbId, toDbId, amount, playerid)
{
    new PgBatch:b = pg_batch_create(g_DB, PG_ISO_SERIALIZABLE, false, 3);
    new q[256];

    pg_format(g_DB, q, sizeof(q),
        "UPDATE players SET cash = cash - %d WHERE id = %d AND cash >= %d RETURNING cash",
        amount, fromDbId, amount
    );
    pg_batch_add(b, q);

    pg_format(g_DB, q, sizeof(q),
        "UPDATE players SET cash = cash + %d WHERE id = %d RETURNING cash",
        amount, toDbId
    );
    pg_batch_add(b, q);

    pg_format(g_DB, q, sizeof(q),
        "INSERT INTO transfer_logs (from_id, to_id, amount) VALUES (%d, %d, %d) RETURNING id",
        fromDbId, toDbId, amount
    );
    pg_batch_add(b, q);

    pg_batch_exec(b, "OnTransferCommitted", "d", playerid);
}

forward OnTransferCommitted(playerid);
public OnTransferCommitted(playerid)
{
    // Read each statement's result using pg_cache_set_result(index)
    pg_cache_set_result(0);
    new senderNewCash;
    pg_cache_get_value_name_int(0, "cash", senderNewCash);

    pg_cache_set_result(2);
    new logId = pg_cache_insert_id();

    printf("[TX] Transfer committed! log_id=%d, sender_cash=%d, playerid=%d",
        logId, senderNewCash, playerid);
    return 1;
}

// Example 2: Interactive Pinned Transaction with Savepoint
stock GrantRewardWithOptionalBadge(accountId, rewardCash, const badgeCode[])
{
    new PgTx:tx = pg_tx_begin(g_DB, PG_ISO_READ_COMMITTED);
    if (tx == PG_INVALID_TX) return 0;

    new q[256];
    pg_format(g_DB, q, sizeof(q),
        "UPDATE players SET cash = cash + %d WHERE id = %d",
        rewardCash, accountId
    );
    pg_tx_query(tx, q, false);

    // Savepoint isolates an optional insert (in Postgres, any error aborts the whole tx without a savepoint!)
    pg_tx_savepoint(tx, "sp_badge");
    pg_format(g_DB, q, sizeof(q),
        "INSERT INTO player_badges (account_id, code) VALUES (%d, '%e')",
        accountId, badgeCode
    );
    pg_tx_query(tx, q, false);
    if (pg_errno(g_DB) != 0)
    {
        pg_tx_rollback_to(tx, "sp_badge");
    }
    else
    {
        pg_tx_release_savepoint(tx, "sp_badge");
    }

    return pg_tx_commit(tx);
}
