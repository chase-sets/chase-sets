import { describe, expect, it } from "vitest";
import { parseStrictJson } from "../domain/strict-json";

describe("strict JSON", () => {
  it.each([
    '{"a":1,"b":[true,false,null],"c":{"d":"x\\u0041\\n"},"e":-1.5e3}',
    "[]",
    '  {"__proto__":{"polluted":true}}  ',
    '"text"',
  ])("parses %s like JSON.parse", (text) => {
    const parsed = parseStrictJson(text);
    expect(parsed).toEqual(JSON.parse(text));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("keeps a __proto__ key as data", () => {
    const parsed = parseStrictJson('{"__proto__":{"x":1}}') as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it.each([
    ["a repeated key", '{"success":false,"errors":["invalid rows"],"success":true,"errors":[]}'],
    ["an escaped spelling of the same key", '{"success":false,"succ\\u0065ss":true}'],
    ["a solidus escape", '{"a/b":1,"a\\/b":2}'],
    ["a nested duplicate", '{"outer":{"k":1,"k":2}}'],
    ["a duplicate inside an array", '[{"k":1,"k":1}]'],
  ])("refuses %s", (_label, text) => {
    expect(() => parseStrictJson(text)).toThrow("strict-json-duplicate-key");
  });

  it.each([
    ["trailing text", '{"a":1} x'],
    ["a trailing comma", '{"a":1,}'],
    ["a bad escape", '"\\x"'],
    ["a raw control character", '"a\tb"'],
    ["a leading zero", "01"],
    ["an empty body", ""],
  ])("refuses %s", (_label, text) => {
    expect(() => parseStrictJson(text)).toThrow("strict-json-invalid");
  });

  it("refuses nesting beyond its depth bound", () => {
    expect(() => parseStrictJson("[".repeat(40) + "]".repeat(40))).toThrow("strict-json-too-deep");
  });
});
