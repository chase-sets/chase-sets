import { describe, expect, it, vi } from "vitest";
import { marketEvidenceSellerDigest } from "../domain/market-evidence";
import { readStagedSellerIdentity } from "../domain/staged-seller-identity";
import { stagedImportReadUrls } from "../domain/tcgplayer-staged-import-qualification";

// No request leaves this file: every answer is a synthetic Response. Issue: https://github.com/chase-sets/chase-sets/issues/12625
const { identityUrl: url } = stagedImportReadUrls("http://127.0.0.1:9");
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    ...init,
  });
const read = (answer: () => Response | Promise<Response>, connectionId = "connection-1") => {
  const request = vi.fn(async (_request: Request) => answer());
  return {
    request,
    result: readStagedSellerIdentity({ url, connectionId, signal: new AbortController().signal, request }),
  };
};

describe("the seller identity read that binds a staged import's reads", () => {
  it("names the signed-in seller only as the connection-salted digest the server holds", async () => {
    const { request, result } = read(() => json({ seller: { sellerKey: "seller-key-1", name: "private-name" } }));
    const digest = await marketEvidenceSellerDigest("connection-1", "seller-key-1");
    expect(await result).toEqual({ kind: "seller", seller: digest });
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    // The same key under another connection is another digest, so it cannot be correlated across sellers.
    expect(await read(() => json({ seller: { sellerKey: "seller-key-1" } }), "connection-2").result).not.toEqual(
      await result,
    );
    const sent = request.mock.calls[0]![0];
    expect(sent).toMatchObject({ url, method: "GET", credentials: "include", redirect: "error", cache: "no-store" });
    expect([...sent.headers.keys()]).toEqual([]);
  });

  it.each([
    ["a 401", () => json({}, { status: 401 })],
    ["a 403", () => json({}, { status: 403 })],
    ["a 404", () => new Response(null, { status: 404 })],
    ["a session that names no seller", () => json({ seller: {} })],
    ["an answer without a seller", () => json({})],
    ["a null answer", () => json(null)],
    ["a blank seller key", () => json({ seller: { sellerKey: "  " } })],
    ["a seller key that is not text", () => json({ seller: { sellerKey: 42 } })],
    ["an overlong seller key", () => json({ seller: { sellerKey: "k".repeat(513) } })],
  ])("reads %s as signed out", async (_name, answer) => {
    expect(await read(answer).result).toEqual({ kind: "signIn" });
  });

  it.each([
    ["a server error", () => json({ seller: { sellerKey: "seller-key-1" } }, { status: 503 })],
    ["a throttled read", () => json({}, { status: 429 })],
    ["a page instead of JSON", () => new Response("<html></html>", { headers: { "content-type": "text/html" } })],
    ["malformed JSON", () => json("{")],
    ["an oversized answer", () => json({ seller: { sellerKey: "seller-key-1" }, padding: "x".repeat(1_048_577) })],
    ["invalid UTF-8", () => new Response(Uint8Array.of(0xc3), { headers: { "content-type": "application/json" } })],
    [
      "a send the budget refused",
      () => {
        throw new Error("cooldown");
      },
    ],
  ])("learns nothing from %s", async (_name, answer) => {
    // A throttled read is the budget's to back off; it says nothing about who is signed in.
    expect(await read(answer).result).toEqual({ kind: "unavailable" });
  });

  it("never throws and never returns the body or the key", async () => {
    const answers = [
      await read(() => json({ seller: { sellerKey: "seller-key-1", email: "private@example.invalid" } })).result,
      await read(() => json({ seller: {} })).result,
      await read(() => json("{")).result,
    ];
    const text = JSON.stringify(answers);
    for (const secret of ["seller-key-1", "private@example.invalid"]) expect(text).not.toContain(secret);
  });
});
