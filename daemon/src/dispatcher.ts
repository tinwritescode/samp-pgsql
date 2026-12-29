import type { PoolManager } from "./pool-manager.ts";
import type { WireRequest, WireResponse } from "./wire.ts";

export async function dispatchRequest(
  manager: PoolManager,
  req: WireRequest,
): Promise<WireResponse> {
  switch (req.kind) {
    case "ping":
      return { kind: "int", ok: true, value: 1 };

    case "init_options":
      return { kind: "int", ok: true, value: manager.initOptions() };

    case "set_option":
      return {
        kind: "int",
        ok: true,
        value: manager.setOption(req.optionId, req.optionType, req.value)
          ? 1
          : 0,
      };

    case "connect": {
      const handleId = await manager.connect({
        host: req.host,
        user: req.user,
        password: req.password,
        database: req.database,
        optionId: req.optionId,
      });
      return { kind: "int", ok: true, value: handleId };
    }

    case "connect_uri": {
      const handleId = await manager.connectUri(req.uri, req.optionId);
      return { kind: "int", ok: true, value: handleId };
    }

    case "connect_file": {
      try {
        const handleId = await manager.connectFile(req.filePath);
        return { kind: "int", ok: true, value: handleId };
      } catch (error) {
        return {
          kind: "error",
          code: 1,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "close":
      return {
        kind: "int",
        ok: true,
        value: (await manager.close(req.handleId)) ? 1 : 0,
      };

    case "unprocessed_queries":
      return {
        kind: "int",
        ok: true,
        value: manager.unprocessedQueries(req.handleId),
      };

    case "errno":
      return { kind: "int", ok: true, value: manager.getErrno(req.handleId) };

    case "error":
      return {
        kind: "string",
        ok: true,
        value: manager.getError(req.handleId),
      };

    case "sqlstate":
      return {
        kind: "string",
        ok: true,
        value: manager.getSqlState(req.handleId),
      };

    case "stat":
      return { kind: "string", ok: true, value: manager.getStat(req.handleId) };

    case "exec":
      return {
        kind: "int",
        ok: true,
        value: manager.exec({
          handleId: req.handleId,
          amxId: req.amxId,
          sql: req.sql,
          params: req.params,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "exec_ordered":
      return {
        kind: "int",
        ok: true,
        value: manager.execOrdered({
          handleId: req.handleId,
          amxId: req.amxId,
          queueKey: req.queueKey,
          sql: req.sql,
          params: req.params,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "exec_sync": {
      const bundle = await manager.execSync({
        handleId: req.handleId,
        sql: req.sql,
        params: req.params,
      });
      if (!bundle) {
        return {
          kind: "error",
          code: manager.getErrno(req.handleId) || 1,
          message: manager.getError(req.handleId) || "exec_sync failed",
        };
      }
      return { kind: "result", bundle };
    }

    case "tx_begin": {
      const txId = await manager.beginTx({
        handleId: req.handleId,
        isolation: req.isolation,
        readOnly: req.readOnly,
      });
      return { kind: "int", ok: true, value: txId };
    }

    case "tx_exec_sync": {
      const bundle = await manager.txExecSync({
        txId: req.txId,
        sql: req.sql,
        params: req.params,
      });
      if (!bundle) {
        return { kind: "error", code: 1, message: "tx_exec_sync failed" };
      }
      return { kind: "result", bundle };
    }

    case "tx_exec":
      return {
        kind: "int",
        ok: true,
        value: manager.txExec({
          txId: req.txId,
          amxId: req.amxId,
          sql: req.sql,
          params: req.params,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "tx_commit":
      return {
        kind: "int",
        ok: true,
        value: (await manager.txCommit({
          txId: req.txId,
          amxId: req.amxId,
          callback: req.callback,
          args: req.args,
        }))
          ? 1
          : 0,
      };

    case "tx_rollback":
      return {
        kind: "int",
        ok: true,
        value: (await manager.txRollback(req.txId)) ? 1 : 0,
      };

    case "tx_is_active":
      return {
        kind: "int",
        ok: true,
        value: manager.txIsActive(req.txId) ? 1 : 0,
      };

    case "tx_savepoint":
      return {
        kind: "int",
        ok: true,
        value: (await manager.txSavepoint(req.txId, req.name)) ? 1 : 0,
      };

    case "tx_rollback_to":
      return {
        kind: "int",
        ok: true,
        value: (await manager.txRollbackTo(req.txId, req.name)) ? 1 : 0,
      };

    case "tx_release_savepoint":
      return {
        kind: "int",
        ok: true,
        value: (await manager.txReleaseSavepoint(req.txId, req.name)) ? 1 : 0,
      };

    case "batch_create":
      return {
        kind: "int",
        ok: true,
        value: manager.batchCreate({
          handleId: req.handleId,
          isolation: req.isolation,
          readOnly: req.readOnly,
          maxRetries: req.maxRetries,
        }),
      };

    case "batch_add":
      return {
        kind: "int",
        ok: true,
        value: manager.batchAdd(req.batchId, req.sql, req.params),
      };

    case "batch_exec":
      return {
        kind: "int",
        ok: true,
        value: manager.batchExec({
          batchId: req.batchId,
          amxId: req.amxId,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "batch_exec_sync": {
      const bundle = await manager.batchExecSync(req.batchId);
      if (!bundle) {
        return { kind: "error", code: 1, message: "batch_exec_sync failed" };
      }
      return { kind: "result", bundle };
    }

    case "batch_discard":
      return {
        kind: "int",
        ok: true,
        value: manager.batchDiscard(req.batchId) ? 1 : 0,
      };

    default: {
      const _exhaustive: never = req;
      return _exhaustive;
    }
  }
}
