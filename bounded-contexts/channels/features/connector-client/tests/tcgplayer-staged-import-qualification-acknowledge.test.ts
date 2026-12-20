import { describe, expect, it } from "vitest";
import { acknowledge } from "../domain/tcgplayer-staged-import-executor";

describe("staged import acknowledgement export", () => {
  it("matches a closed continuation response and returns its value", async () => {
    const response = new Response(JSON.stringify({ stagedPricingUploadId: "abc123" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(
      acknowledge(
        response,
        {
          status: 200,
          contentType: "application/json",
          maxBytes: 65_536,
          fields: [{ key: "stagedPricingUploadId", value: { kind: "continuation" } }],
        },
        "url-safe-token",
      ),
    ).resolves.toBe("abc123");
  });
});
