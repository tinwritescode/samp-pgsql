#include <a_samp>
#include <a_pgsql>

new Pg:g_DB;

// Example 1: Atomic Retryable Batch Transaction with Parameterized Statements ($1, $2)
// Automatically retries PostgreSQL deadlock (40P01) & serialization failure (40001).
stock TransferMoneyAtomic(fromDbId, toDbId, amount, playerid)
{
    new PgBatch:b = pg_batch_create(g_DB, PG_ISO_SERIALIZABLE, false, 3);

    new PgStmt:debit = pg_stmt(g_DB,
        "UPDATE players SET cash = cash - $1 WHERE id = $2 AND cash >= $1 RETURNING cash"
    );
    pg_bind_int(debit, amount);
    pg_bind_int(debit, fromDbId);
    pg_batch_add(b, debit);

    new PgStmt:credit = pg_stmt(g_DB,
        "UPDATE players SET cash = cash + $1 WHERE id = $2 RETURNING cash"
    );
    pg_bind_int(credit, amount);
    pg_bind_int(credit, toDbId);
    pg_batch_add(b, credit);

    new PgStmt:logStmt = pg_stmt(g_DB,
        "INSERT INTO transfer_logs (from_id, to_id, amount) VALUES ($1, $2, $3) RETURNING id"
    );
    pg_bind_int(logStmt, fromDbId);
    pg_bind_int(logStmt, toDbId);
    pg_bind_int(logStmt, amount);
    pg_batch_add(b, logStmt);

    pg_batch_exec(b, "OnTransferCommitted", "d", playerid);
}

forward OnTransferCommitted(PgResult:res, playerid);
public OnTransferCommitted(PgResult:res, playerid)
{
    pg_select_result(res, 0);
    new senderNewCash = pg_int(res, 0, "cash");

    pg_select_result(res, 2);
    new logId = pg_insert_id(res);

    printf("[TX] Committed! log_id=%d, sender_cash=%d, playerid=%d",
        logId, senderNewCash, playerid);
    return 1;
}

// Example 2: Interactive Pinned Transaction with Savepoint
stock GrantRewardWithOptionalBadge(accountId, rewardCash, const badgeCode[])
{
    new PgTx:tx = pg_tx_begin(g_DB, PG_ISO_READ_COMMITTED);
    if (tx == PG_INVALID_TX) return 0;

    new PgStmt:s1 = pg_stmt(g_DB, "UPDATE players SET cash = cash + $1 WHERE id = $2");
    pg_bind_int(s1, rewardCash);
    pg_bind_int(s1, accountId);
    new PgResult:r1 = pg_tx_exec_sync(tx, s1);
    pg_result_free(r1);

    pg_tx_savepoint(tx, "sp_badge");
    new PgStmt:s2 = pg_stmt(g_DB, "INSERT INTO player_badges (account_id, code) VALUES ($1, $2)");
    pg_bind_int(s2, accountId);
    pg_bind_str(s2, badgeCode);
    new PgResult:r2 = pg_tx_exec_sync(tx, s2);
    if (r2 == PG_INVALID_RESULT)
    {
        pg_tx_rollback_to(tx, "sp_badge");
    }
    else
    {
        pg_result_free(r2);
        pg_tx_release_savepoint(tx, "sp_badge");
    }

    return pg_tx_commit(tx);
}
