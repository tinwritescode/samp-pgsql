import {
  type CacheId,
  ExecTimeUnit,
  type ExecTimeUnitValue,
  isCacheId,
  PgFieldType,
  type PgFieldTypeValue,
  type QueryResultBundle,
  type ResultSet,
} from "./types.ts";

interface StoredCache {
  readonly id: CacheId;
  readonly bundle: QueryResultBundle;
  readonly fieldIndexMaps: readonly ReadonlyMap<string, number>[];
  activeResultIndex: number;
  saved: boolean;
}

export type CacheLookupResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function buildFieldIndexMap(result: ResultSet): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < result.fields.length; i += 1) {
    const field = result.fields[i];
    if (field && !map.has(field.name)) {
      map.set(field.name, i);
    }
  }
  return map;
}

function parsePawnInt(raw: string | null): number {
  if (raw === null) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "t" || trimmed === "true") return 1;
  if (trimmed === "f" || trimmed === "false") return 0;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return 0;
  return parsed | 0;
}

function parsePawnFloat(raw: string | null): number {
  if (raw === null) return 0;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

export class CacheStore {
  private nextId = 1;
  private readonly caches = new Map<CacheId, StoredCache>();
  private activeCacheId: CacheId | null = null;

  create(bundle: QueryResultBundle, saved = false): CacheId {
    const rawId = this.nextId;
    this.nextId += 1;
    if (!isCacheId(rawId)) {
      throw new Error("cache id space exhausted");
    }
    const entry: StoredCache = {
      id: rawId,
      bundle,
      fieldIndexMaps: bundle.results.map(buildFieldIndexMap),
      activeResultIndex: 0,
      saved,
    };
    this.caches.set(rawId, entry);
    return rawId;
  }

  setActive(cacheId: number): boolean {
    if (!isCacheId(cacheId)) return false;
    if (!this.caches.has(cacheId)) return false;
    this.activeCacheId = cacheId;
    return true;
  }

  unsetActive(): boolean {
    if (this.activeCacheId === null) return false;
    this.activeCacheId = null;
    return true;
  }

  isAnyActive(): boolean {
    return this.activeCacheId !== null && this.caches.has(this.activeCacheId);
  }

  isValid(cacheId: number): boolean {
    return isCacheId(cacheId) && this.caches.has(cacheId);
  }

  saveActive(): CacheId | 0 {
    const active = this.getActiveEntry();
    if (!active) return 0;
    active.saved = true;
    return active.id;
  }

  deleteCache(cacheId: number): boolean {
    if (!isCacheId(cacheId)) return false;
    const deleted = this.caches.delete(cacheId);
    if (deleted && this.activeCacheId === cacheId) {
      this.activeCacheId = null;
    }
    return deleted;
  }

  /**
   * Called after an async callback finishes executing in Pawn.
   * Mirrors pBlueG's lifetime: ephemeral caches are freed automatically unless
   * the user preserved them via `pg_cache_save()`.
   */
  completeCallback(cacheId: number): void {
    if (!isCacheId(cacheId)) return;
    const entry = this.caches.get(cacheId);
    if (this.activeCacheId === cacheId) {
      this.activeCacheId = null;
    }
    if (entry && !entry.saved) {
      this.caches.delete(cacheId);
    }
  }

  size(): number {
    return this.caches.size;
  }

  private getActiveEntry(): StoredCache | null {
    if (this.activeCacheId === null) return null;
    return this.caches.get(this.activeCacheId) ?? null;
  }

  private getActiveResultSet(): CacheLookupResult<{
    readonly entry: StoredCache;
    readonly result: ResultSet;
    readonly fieldMap: ReadonlyMap<string, number>;
  }> {
    const entry = this.getActiveEntry();
    if (!entry) {
      return { ok: false, error: "no active cache" };
    }
    const result = entry.bundle.results[entry.activeResultIndex];
    const fieldMap = entry.fieldIndexMaps[entry.activeResultIndex];
    if (!result || !fieldMap) {
      return { ok: false, error: "active result index out of range" };
    }
    return { ok: true, value: { entry, result, fieldMap } };
  }

  getRowCount(): CacheLookupResult<number> {
    const active = this.getActiveResultSet();
    if (!active.ok) return active;
    return { ok: true, value: active.value.result.rows.length };
  }

  getFieldCount(): CacheLookupResult<number> {
    const active = this.getActiveResultSet();
    if (!active.ok) return active;
    return { ok: true, value: active.value.result.fields.length };
  }

  getResultCount(): CacheLookupResult<number> {
    const entry = this.getActiveEntry();
    if (!entry) return { ok: false, error: "no active cache" };
    return { ok: true, value: entry.bundle.results.length };
  }

  setResult(resultIndex: number): boolean {
    const entry = this.getActiveEntry();
    if (!entry) return false;
    if (
      !Number.isInteger(resultIndex) ||
      resultIndex < 0 ||
      resultIndex >= entry.bundle.results.length
    ) {
      return false;
    }
    entry.activeResultIndex = resultIndex;
    return true;
  }

  getFieldName(fieldIndex: number): CacheLookupResult<string> {
    const active = this.getActiveResultSet();
    if (!active.ok) return active;
    const field = active.value.result.fields[fieldIndex];
    if (!field) {
      return { ok: false, error: `field index ${fieldIndex} out of bounds` };
    }
    return { ok: true, value: field.name };
  }

  getFieldType(fieldIndex: number): PgFieldTypeValue {
    const active = this.getActiveResultSet();
    if (!active.ok) return PgFieldType.INVALID;
    const field = active.value.result.fields[fieldIndex];
    return field ? field.fieldType : PgFieldType.INVALID;
  }

  private getCellByIndex(
    rowIdx: number,
    colIdx: number,
  ): CacheLookupResult<string | null> {
    const active = this.getActiveResultSet();
    if (!active.ok) return active;
    const row = active.value.result.rows[rowIdx];
    if (!row) {
      return { ok: false, error: `row index ${rowIdx} out of bounds` };
    }
    if (colIdx < 0 || colIdx >= row.length) {
      return { ok: false, error: `column index ${colIdx} out of bounds` };
    }
    return { ok: true, value: row[colIdx] ?? null };
  }

  private getCellByName(
    rowIdx: number,
    colName: string,
  ): CacheLookupResult<string | null> {
    const active = this.getActiveResultSet();
    if (!active.ok) return active;
    const colIdx = active.value.fieldMap.get(colName);
    if (colIdx === undefined) {
      return { ok: false, error: `column '${colName}' not found` };
    }
    return this.getCellByIndex(rowIdx, colIdx);
  }

  getValueIndex(rowIdx: number, colIdx: number): CacheLookupResult<string> {
    const cell = this.getCellByIndex(rowIdx, colIdx);
    if (!cell.ok) return cell;
    return { ok: true, value: cell.value ?? "NULL" };
  }

  getValueIndexInt(rowIdx: number, colIdx: number): CacheLookupResult<number> {
    const cell = this.getCellByIndex(rowIdx, colIdx);
    if (!cell.ok) return cell;
    return { ok: true, value: parsePawnInt(cell.value) };
  }

  getValueIndexFloat(
    rowIdx: number,
    colIdx: number,
  ): CacheLookupResult<number> {
    const cell = this.getCellByIndex(rowIdx, colIdx);
    if (!cell.ok) return cell;
    return { ok: true, value: parsePawnFloat(cell.value) };
  }

  isValueIndexNull(rowIdx: number, colIdx: number): CacheLookupResult<boolean> {
    const cell = this.getCellByIndex(rowIdx, colIdx);
    if (!cell.ok) return cell;
    return { ok: true, value: cell.value === null };
  }

  getValueName(rowIdx: number, colName: string): CacheLookupResult<string> {
    const cell = this.getCellByName(rowIdx, colName);
    if (!cell.ok) return cell;
    return { ok: true, value: cell.value ?? "NULL" };
  }

  getValueNameInt(rowIdx: number, colName: string): CacheLookupResult<number> {
    const cell = this.getCellByName(rowIdx, colName);
    if (!cell.ok) return cell;
    return { ok: true, value: parsePawnInt(cell.value) };
  }

  getValueNameFloat(
    rowIdx: number,
    colName: string,
  ): CacheLookupResult<number> {
    const cell = this.getCellByName(rowIdx, colName);
    if (!cell.ok) return cell;
    return { ok: true, value: parsePawnFloat(cell.value) };
  }

  isValueNameNull(rowIdx: number, colName: string): CacheLookupResult<boolean> {
    const cell = this.getCellByName(rowIdx, colName);
    if (!cell.ok) return cell;
    return { ok: true, value: cell.value === null };
  }

  getAffectedRows(): number {
    const active = this.getActiveResultSet();
    return active.ok ? active.value.result.affectedRows : 0;
  }

  getInsertId(): number {
    const active = this.getActiveResultSet();
    return active.ok ? active.value.result.insertId : 0;
  }

  getExecTime(unit: ExecTimeUnitValue): number {
    const entry = this.getActiveEntry();
    if (!entry) return 0;
    const us = entry.bundle.execTimeUs;
    return unit === ExecTimeUnit.MILLISECONDS ? Math.floor(us / 1000) : us;
  }

  getQueryString(): CacheLookupResult<string> {
    const entry = this.getActiveEntry();
    if (!entry) return { ok: false, error: "no active cache" };
    return { ok: true, value: entry.bundle.query };
  }
}
