import { describe, expect, it } from "vitest";
import { cellToString, expandExponent, rawNumber } from "./cells";
import { normalizeStatementDate } from "../parsers/csvStatementParser";

describe("cellToString — dates", () => {
  it("emits YYYY-MM-DD for a date at midnight", () => {
    expect(cellToString(new Date(Date.UTC(2026, 0, 15)))).toBe("2026-01-15");
  });

  it("emits 'YYYY-MM-DD HH:MM:SS' (space, not T) for a date-time", () => {
    expect(cellToString(new Date(Date.UTC(2026, 0, 15, 9, 20, 11)))).toBe("2026-01-15 09:20:11");
  });

  it("rounds Excel's fractional-day drift to the nearest second", () => {
    expect(cellToString(new Date(Date.UTC(2026, 0, 15, 9, 20, 10, 999)))).toBe(
      "2026-01-15 09:20:11",
    );
    expect(cellToString(new Date(Date.UTC(2026, 0, 15, 9, 20, 11, 400)))).toBe(
      "2026-01-15 09:20:11",
    );
  });

  it("emits HH:MM:SS for a time-only cell on Excel's 1899 base date", () => {
    expect(cellToString(new Date(Date.UTC(1899, 11, 30, 9, 20, 11)))).toBe("09:20:11");
    expect(cellToString(new Date(Date.UTC(1899, 11, 31, 14, 5, 0)))).toBe("14:05:00");
  });

  it("emits an empty string for an invalid Date", () => {
    expect(cellToString(new Date(Number.NaN))).toBe("");
  });

  it("produces strings the statement date normalizer accepts", () => {
    expect(normalizeStatementDate(cellToString(new Date(Date.UTC(2026, 3, 1))))).toBe(
      "2026-04-01T00:00:00.000Z",
    );
    expect(normalizeStatementDate(cellToString(new Date(Date.UTC(2026, 3, 1, 18, 45, 0))))).toBe(
      "2026-04-01T00:00:00.000Z",
    );
  });
});

describe("cellToString — numbers", () => {
  it("keeps a raw numeric cell's digits exactly as stored", () => {
    expect(cellToString(rawNumber("1300000000000012345"))).toBe("1300000000000012345");
    expect(cellToString(rawNumber("2450.50"))).toBe("2450.50");
  });

  it("expands raw scientific notation (how Excel writes huge values) without a float round-trip", () => {
    expect(cellToString(rawNumber("1.3000000000000123E+18"))).toBe("1300000000000012300");
    expect(cellToString(rawNumber("-2.5E-3"))).toBe("-0.0025");
  });

  it("formats plain JS numbers without exponent notation", () => {
    expect(cellToString(42)).toBe("42");
    expect(cellToString(2450.5)).toBe("2450.5");
    expect(cellToString(1e21)).toBe("1000000000000000000000");
    expect(cellToString(Number.NaN)).toBe("");
    expect(cellToString(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("cellToString — other cells", () => {
  it("handles empty, text and boolean cells", () => {
    expect(cellToString(null)).toBe("");
    expect(cellToString(undefined)).toBe("");
    expect(cellToString("NSE:RELIANCE-EQ")).toBe("NSE:RELIANCE-EQ");
    // A TEXT cell that merely looks like scientific notation stays verbatim.
    expect(cellToString("1.5E+3")).toBe("1.5E+3");
    expect(cellToString(true)).toBe("TRUE");
    expect(cellToString(false)).toBe("FALSE");
  });
});

describe("expandExponent", () => {
  it.each([
    ["1.5e3", "1500"],
    ["1E+0", "1"],
    ["-1.25e1", "-12.5"],
    ["5e-1", "0.5"],
    ["1.50e1", "15"],
    ["1.3000000000000123E+18", "1300000000000012300"],
  ])("%s → %s", (input, expected) => {
    expect(expandExponent(input)).toBe(expected);
  });

  it("returns null for non-scientific text", () => {
    expect(expandExponent("12")).toBeNull();
    expect(expandExponent("abc")).toBeNull();
  });
});
