import type { CallbackArg } from "./types.ts";

/**
 * Escapes a string literal value for safe inclusion inside single quotes (`'...'`)
 * in PostgreSQL standard_conforming_strings=on mode.
 *
 * Strips NUL bytes (`\0`) because PostgreSQL text values cannot contain NUL bytes
 * and doubles every single quote (`'` -> `''`).
 */
export function escapePgString(input: string): string {
  return input.replace(/\0/g, "").replace(/'/g, "''");
}

/**
 * Escapes a PostgreSQL SQL identifier (table or column name) for safe inclusion
 * inside double quotes (`"..."`).
 */
export function escapePgIdentifier(input: string): string {
  return input.replace(/\0/g, "").replace(/"/g, '""');
}

function formatFloat(value: number, precision: number | undefined): string {
  if (!Number.isFinite(value)) return "0";
  if (precision !== undefined) {
    return value.toFixed(Math.min(Math.max(precision, 0), 12));
  }
  return String(value);
}

function formatInt(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Math.trunc(value));
}

function formatHex(value: number, uppercase: boolean): string {
  const unsigned = Math.trunc(value) >>> 0;
  const raw = unsigned.toString(16);
  return uppercase ? raw.toUpperCase() : raw;
}

function formatBinary(value: number): string {
  return (Math.trunc(value) >>> 0).toString(2);
}

function argAsNumber(arg: CallbackArg): number {
  switch (arg.kind) {
    case "int":
    case "float":
      return arg.value;
    case "string": {
      const parsed = Number(arg.value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    default: {
      const _exhaustive: never = arg;
      return _exhaustive;
    }
  }
}

function argAsString(arg: CallbackArg): string {
  switch (arg.kind) {
    case "string":
      return arg.value;
    case "int":
      return formatInt(arg.value);
    case "float":
      return formatFloat(arg.value, undefined);
    default: {
      const _exhaustive: never = arg;
      return _exhaustive;
    }
  }
}

/**
 * Implements `pg_format` compatible with pBlueG's `mysql_format` specifiers,
 * plus `%I` for PostgreSQL double-quoted identifiers:
 * - `%e`: escaped string literal content (use inside `'...'`, same as `mysql_format`)
 * - `%q`: escaped AND single-quoted PostgreSQL literal (`'...'`)
 * - `%I`: escaped PostgreSQL identifier content (use inside `"..."`)
 * - `%s`: raw string
 * - `%d` / `%i`: signed 32-bit integer
 * - `%f` / `%.Nf`: floating point number
 * - `%x` / `%X`: hexadecimal unsigned integer
 * - `%b`: binary unsigned integer
 * - `%%`: literal percent sign
 */
export function formatPgQuery(
  template: string,
  args: readonly CallbackArg[],
): string {
  let out = "";
  let argIdx = 0;
  let i = 0;

  while (i < template.length) {
    const ch = template[i];
    if (ch !== "%" || i + 1 >= template.length) {
      out += ch ?? "";
      i += 1;
      continue;
    }

    if (template[i + 1] === "%") {
      out += "%";
      i += 2;
      continue;
    }

    let j = i + 1;
    let precision: number | undefined;
    if (template[j] === ".") {
      j += 1;
      let digits = "";
      while (j < template.length) {
        const digit = template[j];
        if (digit !== undefined && digit >= "0" && digit <= "9") {
          digits += digit;
          j += 1;
        } else {
          break;
        }
      }
      if (digits.length > 0) {
        precision = Number.parseInt(digits, 10);
      }
    }

    const spec = template[j];
    const arg = args[argIdx];
    if (spec === undefined) {
      out += template.slice(i);
      break;
    }

    switch (spec) {
      case "e":
        out += arg ? escapePgString(argAsString(arg)) : "";
        argIdx += 1;
        i = j + 1;
        break;
      case "q":
        out += `'${arg ? escapePgString(argAsString(arg)) : ""}'`;
        argIdx += 1;
        i = j + 1;
        break;
      case "I":
        out += arg ? escapePgIdentifier(argAsString(arg)) : "";
        argIdx += 1;
        i = j + 1;
        break;
      case "s":
        out += arg ? argAsString(arg) : "";
        argIdx += 1;
        i = j + 1;
        break;
      case "d":
      case "i":
        out += arg ? formatInt(argAsNumber(arg)) : "0";
        argIdx += 1;
        i = j + 1;
        break;
      case "f":
        out += arg ? formatFloat(argAsNumber(arg), precision) : "0";
        argIdx += 1;
        i = j + 1;
        break;
      case "x":
        out += arg ? formatHex(argAsNumber(arg), false) : "0";
        argIdx += 1;
        i = j + 1;
        break;
      case "X":
        out += arg ? formatHex(argAsNumber(arg), true) : "0";
        argIdx += 1;
        i = j + 1;
        break;
      case "b":
        out += arg ? formatBinary(argAsNumber(arg)) : "0";
        argIdx += 1;
        i = j + 1;
        break;
      default:
        out += template.slice(i, j + 1);
        i = j + 1;
        break;
    }
  }

  return out;
}
