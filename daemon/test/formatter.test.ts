import { describe, expect, test } from "bun:test";
import {
  escapePgIdentifier,
  escapePgString,
  formatPgQuery,
} from "../src/formatter.ts";

describe("PostgreSQL escaping and formatting", () => {
  test("escapePgString doubles single quotes and strips NUL bytes", () => {
    expect(escapePgString("O'Reilly")).toBe("O''Reilly");
    expect(escapePgString("'; DROP TABLE users; --")).toBe(
      "''; DROP TABLE users; --",
    );
    expect(escapePgString("abc\0def")).toBe("abcdef");
    expect(escapePgString("Nguyễn Văn Ánh")).toBe("Nguyễn Văn Ánh");
  });

  test("escapePgIdentifier doubles double quotes and strips NUL bytes", () => {
    expect(escapePgIdentifier('my"table')).toBe('my""table');
    expect(escapePgIdentifier("col\0name")).toBe("colname");
  });

  test("formatPgQuery supports pBlueG specifiers plus %q and %I", () => {
    const sql = formatPgQuery(
      'SELECT * FROM "%I" WHERE name = \'%e\' AND bio = %q AND id = %d AND score = %.2f AND flags = %X AND bits = %b AND pct = 100%%',
      [
        { kind: "string", value: 'player"accounts' },
        { kind: "string", value: "Tin's Hero" },
        { kind: "string", value: "a'b" },
        { kind: "int", value: 42 },
        { kind: "float", value: 12.3456 },
        { kind: "int", value: 255 },
        { kind: "int", value: 5 },
      ],
    );

    expect(sql).toBe(
      `SELECT * FROM "player""accounts" WHERE name = 'Tin''s Hero' AND bio = 'a''b' AND id = 42 AND score = 12.35 AND flags = FF AND bits = 101 AND pct = 100%`,
    );
  });

  test("formatPgQuery handles raw %s and missing args gracefully", () => {
    expect(
      formatPgQuery("ORDER BY %s LIMIT %d", [
        { kind: "string", value: "id DESC" },
      ]),
    ).toBe("ORDER BY id DESC LIMIT 0");
  });
});
