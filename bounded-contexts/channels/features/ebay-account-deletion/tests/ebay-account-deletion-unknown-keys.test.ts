import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEbayDeletionKeyAuthority } from "../api/signature";
import type { EbayNotificationKeyNames } from "../read-model/key-names";
import { config, keyFetcher, payload, post, signedApp, signedHeader } from "./signed-fixtures";

const minute = 60_000;
const hour = 60 * minute;

/** eBay has the keys in `known`. What it answers about any other name can be set. */
function ebay(known: string[] = [], names: EbayNotificationKeyNames | null = null) {
  const good = keyFetcher();
  const answers = {
    other: () => new Response('{"errors":[{"errorId":195001}]}', { status: 404 }),
    known: undefined as (() => Response) | undefined,
    mint: undefined as (() => Response) | undefined,
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes("/oauth2/token")) return answers.mint?.() ?? good(url, init);
    const isKnown = known.includes(decodeURIComponent(String(url).split("/").at(-1)!));
    return (isKnown ? answers.known?.() : answers.other()) ?? good(url, init);
  });
  const clock = { now: 0 };
  const fixture = signedApp(
    { keyAuthority: createEbayDeletionKeyAuthority(config.applicationAuthority, fetcher, () => clock.now, names) },
    fetcher,
  );
  const asked = (part: string) => fetcher.mock.calls.filter(([url]) => String(url).includes(part)).length;
  return {
    answers,
    clock,
    known,
    send: async (kid: string, scalar = 1) =>
      (await post(fixture.app, payload, signedHeader(payload, scalar, kid))).status,
    keyQuestions: () => asked("/public_key/"),
    tokenQuestions: () => asked("/oauth2/token"),
    told: () => fixture.record.mock.lastCall?.[0],
    recordReceipt: fixture.recordReceipt,
  };
}

describe("ebay-account-deletion-unknown-keys", () => {
  it.each([400, 404])("remembers for ten minutes that eBay answered %s for a name", async (status) => {
    const provider = ebay();
    provider.answers.other = () => new Response("{}", { status });
    for (let i = 0; i < 20; i++) {
      expect(await provider.send("unknown")).toBe(503);
      expect(provider.told()).toMatchObject({ statusCode: 503, retryable: true, keyFetch: "refused" });
    }
    expect(provider.keyQuestions()).toBe(1);
    provider.clock.now = 10 * minute - 1;
    await provider.send("unknown");
    expect(provider.keyQuestions()).toBe(1);

    // eBay can have the key by now.
    provider.known.push("unknown");
    provider.clock.now = 10 * minute;
    expect(await provider.send("unknown")).toBe(200);
    expect(provider.keyQuestions()).toBe(2);
    expect(provider.recordReceipt).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 429, 500])("does not take a %s for an answer about the name", async (status) => {
    const provider = ebay();
    provider.answers.other = () => new Response("{}", { status });
    expect(await provider.send("synthetic")).toBe(503);
    provider.known.push("synthetic");
    expect(await provider.send("synthetic")).toBe(200);
  });

  it("asks eBay about five new names a minute, and has the other notices sent again", async () => {
    const provider = ebay();
    for (let i = 0; i < 200; i++) expect(await provider.send(`new-${i}`)).toBe(503);
    expect(provider.keyQuestions()).toBe(5);
    expect(provider.tokenQuestions()).toBe(1);
    expect(provider.told()).toMatchObject({
      statusCode: 503,
      retryable: true,
      tokenMint: "not-attempted",
      keyFetch: "limited",
      signatureRefusal: null,
    });
    expect(provider.recordReceipt).not.toHaveBeenCalled();

    provider.known.push("real");
    expect(await provider.send("real")).toBe(503);
    provider.clock.now = minute;
    expect(await provider.send("real")).toBe(200);
    expect(provider.keyQuestions()).toBe(6);
  });

  it("counts one question for notices that wait for the same key", async () => {
    const provider = ebay(["real"]);
    const statuses = await Promise.all(Array.from({ length: 20 }, () => provider.send("real")));
    expect(statuses).toEqual(Array(20).fill(200));
    expect(provider.keyQuestions()).toBe(1);
  });

  it("limits new names while eBay gives no token", async () => {
    const provider = ebay();
    provider.answers.mint = () => new Response("{}", { status: 500 });
    for (let i = 0; i < 50; i++) expect(await provider.send(`new-${i}`)).toBe(503);
    expect(provider.tokenQuestions()).toBe(5);
  });

  it("keeps a known key working, and renews it, while new names use the limit up", async () => {
    const provider = ebay(["real"]);
    expect(await provider.send("real")).toBe(200);
    for (const now of [0, hour, 2 * hour, 3 * hour]) {
      provider.clock.now = now;
      for (let i = 0; i < 20; i++) await provider.send(`new-${now}-${i}`);
      expect(provider.told()).toMatchObject({ keyFetch: "limited" });
      expect(await provider.send("real")).toBe(200);
    }
    // At first and after each hour.
    expect(provider.keyQuestions()).toBe(4 * 5 + 3);
  });

  it("renews a known key after an outage, without asking for it on every notice meanwhile", async () => {
    const provider = ebay(["real"]);
    await provider.send("real");
    provider.clock.now = hour;
    provider.answers.known = () => new Response("{}", { status: 500 });
    for (let i = 0; i < 50; i++) expect(await provider.send("real")).toBe(503);
    expect(provider.keyQuestions()).toBe(1 + 5);
    provider.clock.now += minute;
    provider.answers.known = undefined;
    for (let i = 0; i < 20; i++) await provider.send(`new-${i}`);
    expect(await provider.send("real")).toBe(200);
  });

  it("does not take a 400 about a known key for an answer about its name", async () => {
    const provider = ebay(["real"]);
    await provider.send("real");
    provider.clock.now = hour;
    provider.answers.known = () => new Response("{}", { status: 400 });
    expect(await provider.send("real")).toBe(503);
    provider.answers.known = undefined;
    for (let i = 0; i < 20; i++) await provider.send(`new-${i}`);
    expect(await provider.send("real")).toBe(200);
  });

  it("stops treating a key as known once eBay no longer has it", async () => {
    const provider = ebay(["real"]);
    await provider.send("real");
    provider.clock.now = hour;
    provider.known.length = 0;
    for (let i = 0; i < 20; i++) expect(await provider.send("real")).toBe(503);
    expect(provider.keyQuestions()).toBe(2);
    provider.clock.now += 10 * minute;
    for (let i = 0; i < 20; i++) await provider.send(`new-${i}`);
    await provider.send("real");
    expect(provider.told()).toMatchObject({ keyFetch: "limited" });
  });
});

describe("ebay-account-deletion-stored-key-names", () => {
  /** What an earlier process left. */
  function storage(names: string[] = []) {
    return {
      names,
      read: vi.fn(async () => [...names]),
      keep: vi.fn(async (name: string) => void names.push(name)),
    };
  }
  beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it("starts a process with the names that signed stored notices, so new names don't use up their lookups", async () => {
    const stored = storage();
    const first = ebay(["real"], stored);
    expect(await first.send("real")).toBe(200);
    expect(stored.names).toEqual(["real"]);

    const second = ebay(["real"], stored);
    for (let i = 0; i < 20; i++) expect(await second.send(`new-${i}`)).toBe(503);
    expect(second.told()).toMatchObject({ keyFetch: "limited" });
    expect(await second.send("real")).toBe(200);
    // The key itself comes from eBay again.
    expect(second.keyQuestions()).toBe(5 + 1);
    expect(stored.read).toHaveBeenCalledTimes(2);
  });

  it("stores a name once for each time its key was fetched", async () => {
    const stored = storage();
    const provider = ebay(["real"], stored);
    for (let i = 0; i < 20; i++) await provider.send("real");
    expect(stored.keep).toHaveBeenCalledTimes(1);
    provider.clock.now = hour;
    for (let i = 0; i < 20; i++) await provider.send("real");
    expect(stored.keep).toHaveBeenCalledTimes(2);
  });

  it("stores no name before a notice signed with its key is stored", async () => {
    const stored = storage();
    const provider = ebay(["real"], stored);
    await provider.send("unknown");
    provider.recordReceipt.mockResolvedValueOnce("unavailable").mockResolvedValueOnce("conflict");
    expect(await provider.send("real")).toBe(503);
    expect(await provider.send("real")).toBe(409);
    expect(await provider.send("real", 2)).toBe(412);
    expect(stored.keep).not.toHaveBeenCalled();
    expect(await provider.send("real")).toBe(200);
    expect(stored.keep).toHaveBeenCalledExactlyOnceWith("real");
  });

  it("accepts a notice when its key's name cannot be stored, and tries again with the next", async () => {
    const stored = storage();
    stored.keep.mockRejectedValueOnce(new Error("synthetic"));
    const provider = ebay(["real"], stored);
    expect(await provider.send("real")).toBe(200);
    expect(stored.names).toEqual([]);
    expect(await provider.send("real")).toBe(200);
    expect(stored.names).toEqual(["real"]);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic");
  });

  it("works without the stored names, and tries to read them at most five times a minute", async () => {
    const stored = storage(["real"]);
    stored.read.mockRejectedValue(new Error("synthetic"));
    const provider = ebay(["real"], stored);
    expect(await provider.send("real")).toBe(200);
    for (let i = 0; i < 50; i++) await provider.send(`new-${i}`);
    expect(stored.read).toHaveBeenCalledTimes(5);

    stored.read.mockResolvedValue(["later"]);
    provider.known.push("later");
    provider.clock.now = minute;
    for (let i = 0; i < 20; i++) await provider.send(`other-${i}`);
    expect(await provider.send("later")).toBe(200);
    expect(stored.read).toHaveBeenCalledTimes(6);
  });

  it("asks once for the names and once for the key when notices arrive together", async () => {
    const stored = storage(["real"]);
    const provider = ebay(["real"], stored);
    await Promise.all(Array.from({ length: 20 }, () => provider.send("real")));
    expect(stored.read).toHaveBeenCalledTimes(1);
    expect(provider.keyQuestions()).toBe(1);
    expect(stored.keep).toHaveBeenCalledTimes(1);
  });

  it("drops a stored name that eBay no longer has", async () => {
    const provider = ebay([], storage(["real"]));
    for (let i = 0; i < 20; i++) expect(await provider.send("real")).toBe(503);
    expect(provider.keyQuestions()).toBe(1);
    provider.clock.now = 10 * minute;
    for (let i = 0; i < 20; i++) await provider.send(`new-${i}`);
    await provider.send("real");
    expect(provider.told()).toMatchObject({ keyFetch: "limited" });
  });
});
