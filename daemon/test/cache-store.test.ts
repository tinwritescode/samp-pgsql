import { describe, expect, test } from "bun:test";
import { CacheStore } from "../src/cache-store.ts";
import { ExecTimeUnit, mapOidToFieldType, PgFieldType } from "../src/types.ts";

describe("CacheStore", () => {
  const sampleBundle = {
    query: "SELECT id, name, balance, active, note FROM players",
    execTimeUs: 2_500,
    results: [
      {
        fields: [
          { name: "id", oid: 23, fieldType: mapOidToFieldType(23) },
          { name: "name", oid: 1043, fieldType: mapOidToFieldType(1043) },
          { name: "balance", oid: 700, fieldType: mapOidToFieldType(700) },
          { name: "active", oid: 16, fieldType: mapOidToFieldType(16) },
          { name: "note", oid: 25, fieldType: mapOidToFieldType(25) },
        ],
        rows: [
          ["7", "Tin", "1250.75", "t", null],
          ["8", "An", "0.0", "f", "VIP"],
        ],
        affectedRows: 2,
        insertId: 0,
      },
      {
        fields: [{ name: "total", oid: 20, fieldType: mapOidToFieldType(20) }],
        rows: [["99"]],
        affectedRows: 1,
        insertId: 0,
      },
    ],
  };

  test("reads rows, fields, values by index and name, booleans, floats, and nulls", () => {
    const store = new CacheStore();
    const id = store.create(sampleBundle, false);
    expect(store.setActive(id)).toBe(true);
    expect(store.isAnyActive()).toBe(true);

    expect(store.getRowCount()).toEqual({ ok: true, value: 2 });
    expect(store.getFieldCount()).toEqual({ ok: true, value: 5 });
    expect(store.getResultCount()).toEqual({ ok: true, value: 2 });
    expect(store.getFieldName(1)).toEqual({ ok: true, value: "name" });
    expect(store.getFieldType(0)).toBe(PgFieldType.INT4);
    expect(store.getFieldType(3)).toBe(PgFieldType.BOOL);

    expect(store.getValueNameInt(0, "id")).toEqual({ ok: true, value: 7 });
    expect(store.getValueName(0, "name")).toEqual({ ok: true, value: "Tin" });
    expect(store.getValueNameFloat(0, "balance")).toEqual({
      ok: true,
      value: 1250.75,
    });
    expect(store.getValueNameInt(0, "active")).toEqual({ ok: true, value: 1 });
    expect(store.getValueIndexInt(1, 3)).toEqual({ ok: true, value: 0 });
    expect(store.isValueNameNull(0, "note")).toEqual({ ok: true, value: true });
    expect(store.isValueNameNull(1, "note")).toEqual({
      ok: true,
      value: false,
    });
    expect(store.getValueName(0, "note")).toEqual({ ok: true, value: "NULL" });

    expect(store.getExecTime(ExecTimeUnit.MICROSECONDS)).toBe(2_500);
    expect(store.getExecTime(ExecTimeUnit.MILLISECONDS)).toBe(2);
    expect(store.getQueryString()).toEqual({
      ok: true,
      value: sampleBundle.query,
    });

    // Switch to second result set (multi-statement)
    expect(store.setResult(1)).toBe(true);
    expect(store.getRowCount()).toEqual({ ok: true, value: 1 });
    expect(store.getValueNameInt(0, "total")).toEqual({ ok: true, value: 99 });
  });

  test("ephemeral cache is freed after callback unless saved via saveActive", () => {
    const store = new CacheStore();
    const ephemeral = store.create(sampleBundle, false);
    store.setActive(ephemeral);
    store.completeCallback(ephemeral);
    expect(store.isValid(ephemeral)).toBe(false);
    expect(store.isAnyActive()).toBe(false);

    const persistent = store.create(sampleBundle, false);
    store.setActive(persistent);
    expect(store.saveActive()).toBe(persistent);
    store.completeCallback(persistent);
    expect(store.isValid(persistent)).toBe(true);
    expect(store.isAnyActive()).toBe(false);

    expect(store.setActive(persistent)).toBe(true);
    expect(store.deleteCache(persistent)).toBe(true);
    expect(store.isValid(persistent)).toBe(false);
  });
});
