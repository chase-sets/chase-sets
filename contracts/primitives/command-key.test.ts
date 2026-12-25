import { describe, expect, it } from "vitest";
import { COMMAND_KEY_MAX_LENGTH, readCommandKey } from "./command-key";

describe("command key", () => {
  it.each([
    ["a UUID", "3f2b8c1e-6a4d-4e9b-b7c2-1d0e5f6a7b81"],
    ["a composed key", "sup_01JZ6DKP7S7Z4AZ5N5E6K7M8N9:platform-remedy-proposal"],
    ["a key with letters outside ASCII", "Verkauf-Köln-\u{1F0CF}"],
    ["a key at the limit", "k".repeat(COMMAND_KEY_MAX_LENGTH)],
  ])("accepts %s", (_name, key) => {
    expect(readCommandKey(key)).toEqual({ key, error: null });
  });

  it("drops the space around a key before measuring it", () => {
    const key = "k".repeat(COMMAND_KEY_MAX_LENGTH);
    expect(readCommandKey(`  ${key}\n`)).toEqual({ key, error: null });
  });

  it.each([undefined, null, "", "   ", 7, {}, ["sale-1"]])("asks for a key instead of %j", (value) => {
    expect(readCommandKey(value)).toEqual({ key: null, error: "The idempotency key is required." });
  });

  it("refuses a key over the limit, or over the limit a caller sets", () => {
    expect(readCommandKey("k".repeat(COMMAND_KEY_MAX_LENGTH + 1))).toEqual({
      key: null,
      error: "The idempotency key must be 200 characters or fewer.",
    });
    expect(readCommandKey("k".repeat(COMMAND_KEY_MAX_LENGTH + 1), { maxLength: 512 }).error).toBeNull();
    expect(readCommandKey("k".repeat(513), { maxLength: 512, name: "The correction id" }).error).toBe(
      "The correction id must be 512 characters or fewer.",
    );
  });

  it.each(["a\u0000b", "a\nb", "a\u0085b", "a\ud800b", "\udc00"])("refuses the unstorable key %j", (value) => {
    expect(readCommandKey(value)).toEqual({
      key: null,
      error: "The idempotency key contains characters that cannot be used.",
    });
  });
});
