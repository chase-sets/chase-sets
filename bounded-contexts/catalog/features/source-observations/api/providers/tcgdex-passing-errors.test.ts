import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tcgdexPokemonTcgProviderProfile } from "../provider-integration-profiles";
import { fetchTcgdexExpansionOptions, fetchTcgdexSetObservationPayloads } from "./tcgdex-client";
import {
  createProviderSendAdmission,
  ProviderSendStoppedError,
  runCatalogProviderWork,
  runProviderSendRequest,
  type ProviderSendDebit,
} from "./provider-send-admission";

const setUrl = "https://api.tcgdex.net/v2/en/sets/neo4";
const cardUrl = "https://api.tcgdex.net/v2/en/cards/neo4-20";

type Answer = () => Response | Promise<Response>;
const refused =
  (status: number, headers?: Record<string, string>): Answer =>
  () =>
    new Response("synthetic", { status, headers });
const dropped: Answer = () => Promise.reject(new TypeError("fetch failed"));
const cutOff: Answer = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new TypeError("terminated"));
      },
    }),
  );

/** Answers for a set of one card. What is queued for an address comes before its right answer. */
function provider(queued: Readonly<Record<string, readonly Answer[]>>) {
  const askedAt: Array<readonly [string, number]> = [];
  const start = Date.now();
  const left = new Map(Object.entries(queued).map(([url, answers]) => [url, [...answers]]));
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    askedAt.push([url, Date.now() - start]);
    const next = left.get(url)?.shift();
    if (next) return next();
    if (url === setUrl)
      return Response.json({
        id: "neo4",
        name: "Neo Destiny",
        cardCount: { total: 1 },
        cards: [{ id: "neo4-20", localId: "20", name: "Unown" }],
      });
    if (url === cardUrl)
      return Response.json({
        id: "neo4-20",
        localId: "20",
        name: "Unown",
        category: "Pokemon",
        set: { id: "neo4", name: "Neo Destiny" },
        variants: { normal: true },
      });
    return new Response(null, { status: 404 });
  };
  return { fetch, askedAt, timesOf: (url: string) => askedAt.filter(([of]) => of === url).map(([, at]) => at) };
}

const importSet = (fetch: typeof globalThis.fetch, onProgress?: () => void) =>
  fetchTcgdexSetObservationPayloads({
    profile: tcgdexPokemonTcgProviderProfile,
    languageCode: "en",
    setId: "neo4",
    fetch,
    onProgress,
  });

const realTick = setImmediate;

/** What came of it, with every pause passed at once. */
async function settled<T>(work: Promise<T>) {
  let isDone = false;
  const result = work
    .then(
      (value) => ({ value, message: null, error: null }),
      (error: unknown) => ({ value: null, message: error instanceof Error ? error.message : null, error }),
    )
    .finally(() => {
      isDone = true;
    });
  while (!isDone) {
    // The clock moves only once the answers so far are read.
    for (let tick = 0; tick < 5; tick += 1) await new Promise<void>((resolve) => realTick(resolve));
    if (!isDone) await vi.advanceTimersToNextTimerAsync();
  }
  return result;
}

describe("TCGdex reads of an import while the provider cannot answer", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-31T04:17:11.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["502", refused(502)],
    ["503", refused(503)],
    ["504", refused(504)],
    ["429", refused(429)],
    ...[520, 521, 522, 523, 524].map((status) => [String(status), refused(status)] as const),
    ["a refused connection", dropped],
    ["a connection that drops within the answer", cutOff],
  ])("asks for the card again after %s", async (_name, answer) => {
    const { fetch, timesOf } = provider({ [cardUrl]: [answer] });
    const { value } = await settled(importSet(fetch));
    expect(value).toHaveLength(1);
    expect(timesOf(cardUrl)).toEqual([0, 1_000]);
    expect(timesOf(setUrl)).toEqual([0]);
  });

  it("asks for the set again as well", async () => {
    const { fetch, timesOf } = provider({ [setUrl]: [refused(502)] });
    expect((await settled(importSet(fetch))).value).toHaveLength(1);
    expect(timesOf(setUrl)).toEqual([0, 1_000]);
  });

  it("gives up after the fourth 502", async () => {
    const { fetch, timesOf } = provider({ [cardUrl]: Array.from({ length: 5 }, () => refused(502)) });
    const { message } = await settled(importSet(fetch));
    expect(message).toBe(`TCGdex request failed with 502 for ${cardUrl}.`);
    expect(timesOf(cardUrl)).toEqual([0, 1_000, 5_000, 20_000]);
  });

  it("gives up after the fourth dropped connection with its own error", async () => {
    const { fetch, timesOf } = provider({ [cardUrl]: Array.from({ length: 5 }, () => dropped) });
    expect((await settled(importSet(fetch))).message).toBe("fetch failed");
    expect(timesOf(cardUrl)).toHaveLength(4);
  });

  it.each([400, 403, 404, 408, 500, 501, 525])("fails at once on %i", async (status) => {
    const { fetch, timesOf } = provider({ [cardUrl]: [refused(status)] });
    expect((await settled(importSet(fetch))).message).toBe(`TCGdex request failed with ${status} for ${cardUrl}.`);
    expect(timesOf(cardUrl)).toEqual([0]);
  });

  it("fails at once on an answer that is no JSON", async () => {
    const { fetch, timesOf } = provider({ [cardUrl]: [() => new Response("<html>")] });
    expect((await settled(importSet(fetch))).error).toBeInstanceOf(SyntaxError);
    expect(timesOf(cardUrl)).toEqual([0]);
  });

  it.each([
    ["seconds", "30", 30_000],
    ["a date", "Thu, 31 Dec 2026 04:17:23 GMT", 12_000],
    ["less than the pause", "0", 1_000],
    ["something else", "soon", 1_000],
  ])("waits as long as Retry-After asks for: %s", async (_name, retryAfter, waited) => {
    const { fetch, timesOf } = provider({ [cardUrl]: [refused(429, { "Retry-After": retryAfter })] });
    expect((await settled(importSet(fetch))).value).toHaveLength(1);
    expect(timesOf(cardUrl)).toEqual([0, waited]);
  });

  it("does not ask again where Retry-After is longer than 30 seconds", async () => {
    const { fetch, timesOf } = provider({ [cardUrl]: [refused(429, { "Retry-After": "3600" })] });
    expect((await settled(importSet(fetch))).message).toBe(`TCGdex request failed with 429 for ${cardUrl}.`);
    expect(timesOf(cardUrl)).toEqual([0]);
  });

  it("waits no longer than two minutes for one set", async () => {
    const slow = () => refused(503, { "Retry-After": "30" });
    const { fetch, askedAt } = provider({ [setUrl]: [slow(), slow(), slow()], [cardUrl]: [slow(), slow(), slow()] });
    expect((await settled(importSet(fetch))).message).toBe(`TCGdex request failed with 503 for ${cardUrl}.`);
    expect(askedAt.at(-1)).toEqual([cardUrl, 120_000]);
    expect(askedAt).toHaveLength(6);
  });

  it("says that it is still there while it waits, and stops when the work was stopped", async () => {
    const { fetch, timesOf } = provider({ [cardUrl]: [refused(503, { "Retry-After": "30" })] });
    const start = Date.now();
    const said: number[] = [];
    const { message } = await settled(
      importSet(fetch, () => {
        const at = Date.now() - start;
        said.push(at);
        if (at >= 6_000) throw new Error("stopped");
      }),
    );
    expect(message).toBe("stopped");
    expect(said).toEqual([0, 0, 2_000, 4_000, 6_000]);
    expect(timesOf(cardUrl)).toEqual([0]);
  });

  it("counts every try as a request and asks no more once the window refuses", async () => {
    const { fetch, timesOf } = provider({ [cardUrl]: Array.from({ length: 5 }, () => refused(502)) });
    let sequence = 0;
    const debit = vi.fn(
      async (): Promise<ProviderSendDebit> =>
        ++sequence > 3
          ? { state: "refused", code: "quota-exhausted" }
          : { state: "admitted", windowId: "window-1", sequence },
    );
    const ledger = { debit, settle: async () => {}, stop: async () => {}, bind: async () => null };
    const admission = createProviderSendAdmission({ enabled: true, ledger });
    const { error } = await settled(
      runCatalogProviderWork(admission, () =>
        runProviderSendRequest({ provider: "tcgdex", category: "payload" }, () => importSet(fetch)),
      ),
    );
    expect(error).toBeInstanceOf(ProviderSendStoppedError);
    // The set, the card twice, and the refused one.
    expect(debit).toHaveBeenCalledTimes(4);
    expect(timesOf(cardUrl)).toHaveLength(2);
  });

  it("asks for an import's list of sets again, and fails with the words of a list", async () => {
    const seriesUrl = "https://api.tcgdex.net/v2/en/series/neo";
    const answered: Answer = () =>
      Response.json({ id: "neo", name: "Neo", sets: [{ id: "neo4", name: "Neo Destiny" }] });
    const listSets = (fetch: typeof globalThis.fetch, onWaiting: () => void) =>
      fetchTcgdexExpansionOptions({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        seriesId: "neo",
        fetch,
        onWaiting,
      });

    const once = provider({ [seriesUrl]: [refused(502), answered] });
    const onWaiting = vi.fn();
    expect((await settled(listSets(once.fetch, onWaiting))).value).toMatchObject([{ expansionId: "neo4" }]);
    expect(once.timesOf(seriesUrl)).toEqual([0, 1_000]);
    expect(onWaiting).toHaveBeenCalled();

    const down = provider({ [seriesUrl]: Array.from({ length: 5 }, () => refused(503)) });
    const { message } = await settled(listSets(down.fetch, onWaiting));
    expect(message).toBe("TCGdex option query failed with upstream HTTP 503.");
    expect(down.timesOf(seriesUrl)).toEqual([0, 1_000, 5_000, 20_000]);
  });

  it("leaves a list that somebody waits for as it was", async () => {
    const listUrl = "https://api.tcgdex.net/v2/en/sets";
    const { fetch, timesOf } = provider({ [listUrl]: [refused(503)] });
    const options = fetchTcgdexExpansionOptions({
      profile: tcgdexPokemonTcgProviderProfile,
      languageCode: "en",
      fetch,
    });
    expect((await settled(options)).message).toBe("TCGdex option query failed with upstream HTTP 503.");
    expect(timesOf(listUrl)).toEqual([0]);
  });
});
