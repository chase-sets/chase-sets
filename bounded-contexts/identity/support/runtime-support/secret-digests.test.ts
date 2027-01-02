import { createHash, timingSafeEqual } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { equalSha256HexDigests } from "./secret-digests";

vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return { ...original, timingSafeEqual: vi.fn(original.timingSafeEqual) };
});

describe("SHA-256 digests of secrets", () => {
  const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
  const stored = digest("synthetic-api-secret");

  it.each(["synthetic-api-secret", "different-secret"])(
    "compares the 32-byte digest of %s in constant time",
    (secret) => {
      vi.mocked(timingSafeEqual).mockClear();

      expect(equalSha256HexDigests(digest(secret), stored)).toBe(secret === "synthetic-api-secret");
      expect(timingSafeEqual).toHaveBeenCalledExactlyOnceWith(
        Buffer.from(digest(secret), "hex"),
        Buffer.from(stored, "hex"),
      );
    },
  );

  it.each(["a".repeat(62), "g".repeat(64), `${stored}\n`])("rejects a malformed secret digest", (malformed) => {
    vi.mocked(timingSafeEqual).mockClear();

    expect(equalSha256HexDigests(stored, malformed)).toBe(false);
    expect(timingSafeEqual).not.toHaveBeenCalled();
  });
});
