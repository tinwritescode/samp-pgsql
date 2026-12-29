import type { PoolManager } from "./pool-manager.ts";
import { ExecTimeUnit } from "./types.ts";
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
      return {
        kind: "string",
        ok: true,
        value: manager.getStat(req.handleId),
      };

    case "escape_string":
      return {
        kind: "string",
        ok: true,
        value: manager.escapeString(req.input),
      };

    case "escape_identifier":
      return {
        kind: "string",
        ok: true,
        value: manager.escapeIdentifier(req.input),
      };

    case "format":
      return {
        kind: "string",
        ok: true,
        value: manager.format(req.template, req.args),
      };

    case "tquery":
      return {
        kind: "int",
        ok: true,
        value: manager.enqueueTQuery({
          handleId: req.handleId,
          amxId: req.amxId,
          query: req.query,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "pquery":
      return {
        kind: "int",
        ok: true,
        value: manager.enqueuePQuery({
          handleId: req.handleId,
          amxId: req.amxId,
          query: req.query,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "query": {
      const cacheId = await manager.executeSyncQuery({
        handleId: req.handleId,
        query: req.query,
        useCache: req.useCache,
      });
      return { kind: "int", ok: true, value: cacheId };
    }

    case "tquery_file":
      return {
        kind: "int",
        ok: true,
        value: manager.enqueueTQueryFile({
          handleId: req.handleId,
          amxId: req.amxId,
          filePath: req.filePath,
          callback: req.callback,
          args: req.args,
        })
          ? 1
          : 0,
      };

    case "query_file": {
      try {
        const cacheId = await manager.executeSyncQueryFile({
          handleId: req.handleId,
          filePath: req.filePath,
          useCache: req.useCache,
        });
        return { kind: "int", ok: true, value: cacheId };
      } catch (error) {
        return {
          kind: "error",
          code: 1,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "cache_get_row_count": {
      const r = manager.cache.getRowCount();
      return r.ok
        ? { kind: "int", ok: true, value: r.value }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_get_field_count": {
      const r = manager.cache.getFieldCount();
      return r.ok
        ? { kind: "int", ok: true, value: r.value }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_get_result_count": {
      const r = manager.cache.getResultCount();
      return r.ok
        ? { kind: "int", ok: true, value: r.value }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_get_field_name": {
      const r = manager.cache.getFieldName(req.fieldIndex);
      return r.ok
        ? { kind: "string", ok: true, value: r.value }
        : { kind: "string", ok: false, value: "" };
    }

    case "cache_get_field_type":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.getFieldType(req.fieldIndex),
      };

    case "cache_set_result":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.setResult(req.resultIndex) ? 1 : 0,
      };

    case "cache_get_value_index": {
      const r = manager.cache.getValueIndex(req.rowIdx, req.colIdx);
      return r.ok
        ? { kind: "string", ok: true, value: r.value }
        : { kind: "string", ok: false, value: "" };
    }

    case "cache_get_value_index_int": {
      const r = manager.cache.getValueIndexInt(req.rowIdx, req.colIdx);
      return r.ok
        ? { kind: "int", ok: true, value: r.value }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_get_value_index_float": {
      const r = manager.cache.getValueIndexFloat(req.rowIdx, req.colIdx);
      return r.ok
        ? { kind: "float", ok: true, value: r.value }
        : { kind: "float", ok: false, value: 0 };
    }

    case "cache_is_value_index_null": {
      const r = manager.cache.isValueIndexNull(req.rowIdx, req.colIdx);
      return r.ok
        ? { kind: "int", ok: true, value: r.value ? 1 : 0 }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_get_value_name": {
      const r = manager.cache.getValueName(req.rowIdx, req.colName);
      return r.ok
        ? { kind: "string", ok: true, value: r.value }
        : { kind: "string", ok: false, value: "" };
    }

    case "cache_get_value_name_int": {
      const r = manager.cache.getValueNameInt(req.rowIdx, req.colName);
      return r.ok
        ? { kind: "int", ok: true, value: r.value }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_get_value_name_float": {
      const r = manager.cache.getValueNameFloat(req.rowIdx, req.colName);
      return r.ok
        ? { kind: "float", ok: true, value: r.value }
        : { kind: "float", ok: false, value: 0 };
    }

    case "cache_is_value_name_null": {
      const r = manager.cache.isValueNameNull(req.rowIdx, req.colName);
      return r.ok
        ? { kind: "int", ok: true, value: r.value ? 1 : 0 }
        : { kind: "int", ok: false, value: 0 };
    }

    case "cache_save":
      return { kind: "int", ok: true, value: manager.cache.saveActive() };

    case "cache_delete":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.deleteCache(req.cacheId) ? 1 : 0,
      };

    case "cache_set_active":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.setActive(req.cacheId) ? 1 : 0,
      };

    case "cache_unset_active":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.unsetActive() ? 1 : 0,
      };

    case "cache_is_any_active":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.isAnyActive() ? 1 : 0,
      };

    case "cache_is_valid":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.isValid(req.cacheId) ? 1 : 0,
      };

    case "cache_affected_rows":
      return { kind: "int", ok: true, value: manager.cache.getAffectedRows() };

    case "cache_insert_id":
      return { kind: "int", ok: true, value: manager.cache.getInsertId() };

    case "cache_get_exec_time":
      return {
        kind: "int",
        ok: true,
        value: manager.cache.getExecTime(
          req.unit === ExecTimeUnit.MILLISECONDS
            ? ExecTimeUnit.MILLISECONDS
            : ExecTimeUnit.MICROSECONDS,
        ),
      };

    case "cache_get_query_string": {
      const r = manager.cache.getQueryString();
      return r.ok
        ? { kind: "string", ok: true, value: r.value }
        : { kind: "string", ok: false, value: "" };
    }

    case "cache_complete_callback":
      manager.cache.completeCallback(req.cacheId);
      return { kind: "int", ok: true, value: 1 };

    case "tx_begin": {
      const txId = await manager.beginTx({
        handleId: req.handleId,
        isolation: req.isolation,
        readOnly: req.readOnly,
      });
      return { kind: "int", ok: true, value: txId };
    }

    case "tx_query": {
      const cacheId = await manager.txQuery({
        txId: req.txId,
        query: req.query,
        useCache: req.useCache,
      });
      return { kind: "int", ok: true, value: cacheId };
    }

    case "tx_tquery":
      return {
        kind: "int",
        ok: true,
        value: manager.txTQuery({
          txId: req.txId,
          amxId: req.amxId,
          query: req.query,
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
        value: manager.batchAdd(req.batchId, req.query),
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
      const cacheId = await manager.batchExecSync(req.batchId, req.useCache);
      return { kind: "int", ok: true, value: cacheId };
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
