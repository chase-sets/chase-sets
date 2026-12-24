import { describe, expect, it, vi } from "vitest";
import { createOperatorBackground, type OperatorAdapters } from "../domain/extension/background";
import { isStatus, operatorOrigins, type OperatorEnvironment, type OperatorStatus } from "../domain/extension/protocol";
import { emptyOperatorRecord, operatorFailureKey, operatorRecordKey } from "../domain/extension/record";
import { parseSealedAnswer } from "../domain/extension/sealed-products/answer-contract";
import { detail, page, response, selection } from "./extension/sealed-products/fixture";

const grants = { staging: "A".repeat(43), production: "B".repeat(42) + "E" } as const;
const secret = "https://provider.invalid/?token=synthetic-secret";
const setNames = {
  kind: "set-names",
  requestId: "00000000-0000-4000-8000-000000000001",
  productLineId: 1,
  expiresAt: "2099-01-01T00:15:00.000Z",
};
const sealed = { ...setNames, kind: "sealed-products", setNameId: 42, searchName: "Synthetic Set" };
const popup = {
  id: "test",
  url: "chrome-extension://test/popup.html",
  origin: "chrome-extension://test",
  hasTab: false,
};
const envelope = (request: unknown) => Response.json({ contractVersion: 2, request });
const environmentOf = (url: string): OperatorEnvironment =>
  url.startsWith(operatorOrigins.staging) ? "staging" : "production";

function harness(paired: readonly OperatorEnvironment[] = ["staging"]) {
  const stored = new Map<string, unknown>(
    paired.map((environment) => [
      operatorRecordKey(environment),
      { ...emptyOperatorRecord(environment), grant: grants[environment], state: "idle" },
    ]),
  );
  const polls: OperatorEnvironment[] = [];
  const answers: { environment: OperatorEnvironment; body: unknown }[] = [];
  // What each environment's server says to the next poll, and to every answer.
  const next: Record<OperatorEnvironment, () => Response> = {
    staging: () => envelope(null),
    production: () => envelope(null),
  };
  const reply = { answer: () => Response.json({ outcome: "recorded" }) };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const environment = environmentOf(String(input));
    if (init?.method === "POST") {
      answers.push({ environment, body: JSON.parse(String(init.body)) });
      return reply.answer();
    }
    polls.push(environment);
    return next[environment]();
  });
  const dispatch = vi.fn<NonNullable<OperatorAdapters["dispatchObservationRequest"]>>(async (_env, _request, post) => {
    await post(JSON.stringify({ failure: "provider-request-failed" }));
  });
  const write = vi.fn(async (key: string, value: unknown) => {
    stored.set(key, value);
  });
  // The browser refuses the pairing record once, as a full or failing profile does.
  const refusePairingWriteOnce = () => {
    let refused = false;
    write.mockImplementation(async (key, value) => {
      if (!refused && key === operatorRecordKey("staging")) {
        refused = true;
        throw new Error(secret);
      }
      stored.set(key, value);
    });
  };
  const start = (adapters: Partial<OperatorAdapters> = {}) =>
    createOperatorBackground({
      fetch,
      dispatchObservationRequest: dispatch,
      storage: { restrictToTrustedContexts: async () => {}, read: async (key) => stored.get(key), write },
      badge: async () => {},
      providerReadsArePaced: true,
      ...adapters,
    });
  return { start, stored, polls, answers, next, reply, fetch, dispatch, write, refusePairingWriteOnce };
}

type Worker = ReturnType<typeof createOperatorBackground>;
async function statusOf(worker: Worker, environment: OperatorEnvironment = "staging") {
  const value = await worker.receive({ action: "status", environment }, popup, "test");
  // The popup bridge relays only a status this check admits.
  expect(isStatus(value)).toBe(true);
  return value as OperatorStatus;
}
const codes = async (worker: Worker, environment?: OperatorEnvironment) =>
  (await statusOf(worker, environment)).failures.map(({ code }) => code);

describe("a background poll that throws", () => {
  const broken = {
    keepAlive: () => {
      throw new Error(secret);
    },
  };

  it("is recorded for a scheduled poll and survives a worker restart", async () => {
    const h = harness();
    await h.start(broken).pollObservations();
    expect((await statusOf(h.start())).failures).toEqual([
      { code: "poll-exception", at: expect.stringMatching(/^\d{4}-.*Z$/) },
    ]);
  });

  it("is recorded for Run now", async () => {
    const h = harness();
    const worker = h.start(broken);
    await worker.receive({ action: "poll-now", environment: "staging" }, popup, "test");
    await vi.waitFor(async () => expect(await codes(worker)).toEqual(["poll-exception"]));
  });

  it("still shows when the browser refuses to store it", async () => {
    const h = harness();
    h.write.mockRejectedValue(new Error(secret));
    const worker = h.start(broken);
    await worker.pollObservations();
    expect(await statusOf(worker)).toMatchObject({
      paired: true,
      state: "idle",
      failures: [{ code: "poll-exception" }],
    });
  });

  it("survives a worker restart when the refused write was the pairing record's own", async () => {
    const h = harness();
    h.next.staging = () => new Response(null, { status: 503, headers: { "Retry-After": "600" } });
    h.refusePairingWriteOnce();
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["poll-exception"]);
    // This worker stops using the pairing; the next one reads it unchanged, with the reason beside it.
    expect(await statusOf(worker)).toMatchObject({ paired: false, state: "upgrade-required" });
    expect(await statusOf(h.start())).toMatchObject({
      paired: true,
      state: "idle",
      failures: [{ code: "poll-exception" }],
    });
  });

  it("says nothing for an environment that was never paired", async () => {
    const h = harness();
    const worker = h.start(broken);
    await worker.pollObservations();
    expect(await codes(worker, "production")).toEqual([]);
    expect(h.stored.has(operatorFailureKey("production"))).toBe(false);
  });
});

describe("a poll Catalog does not answer", () => {
  it.each([
    [
      "poll-unavailable",
      () => {
        throw new TypeError(secret);
      },
    ],
    ["poll-unavailable", () => new Response(secret, { status: 503 })],
    ["poll-refused", () => Response.json({ code: "environment-refused" }, { status: 403 })],
    ["poll-invalid-response", () => envelope({ ...setNames, kind: "newer-than-this-extension" })],
  ])("is recorded as %s, and a later answered poll clears it", async (code, response) => {
    const h = harness();
    h.next.staging = response;
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual([code]);
    expect(h.polls).toEqual(["staging"]);
    h.next.staging = () => envelope(null);
    await worker.pollObservations();
    expect(await codes(worker)).toEqual([]);
    expect(await codes(h.start())).toEqual([]);
  });
});

describe("a dispatch that throws", () => {
  it("is recorded and answered to Catalog with a fixed code, without asking for more work", async () => {
    const h = harness();
    h.next.staging = () => envelope(setNames);
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-exception"]);
    expect(h.answers).toEqual([{ environment: "staging", body: { failure: "extension-unavailable" } }]);
    // The next request waits for the next alarm, as after any other failure.
    expect(h.polls).toEqual(["staging"]);
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it("answers a sealed request in the sealed answer's own closed form", async () => {
    const h = harness();
    h.next.staging = () => envelope(sealed);
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    await h.start().pollObservations();
    const answer = { kind: "failure", code: "extension-unavailable", endpointCode: null };
    expect(h.answers).toEqual([{ environment: "staging", body: answer }]);
    expect(parseSealedAnswer(answer, null)).toEqual(answer);
  });

  it("stays on the page through later empty polls until an answer is recorded", async () => {
    const h = harness();
    h.next.staging = () => envelope(setNames);
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    const worker = h.start();
    await worker.pollObservations();
    h.next.staging = () => envelope(null);
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-exception"]);
    h.next.staging = () => envelope(setNames);
    await worker.pollObservations();
    expect(await codes(worker)).toEqual([]);
  });

  it("keeps the local record when Catalog cannot be told", async () => {
    const h = harness();
    h.next.staging = () => envelope(setNames);
    h.reply.answer = () => new Response(null, { status: 409 });
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-exception"]);
  });

  it("does not say there is no result when Catalog recorded it and only the local note of it failed", async () => {
    const h = harness();
    h.next.staging = () => envelope(sealed);
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    await h.start().pollObservations();
    expect(await codes(h.start())).toEqual(["dispatch-exception"]);
    h.answers.length = 0;
    h.refusePairingWriteOnce();
    const worker = h.start();
    await worker.pollObservations();
    expect(h.answers).toHaveLength(1);
    expect(await codes(worker)).toEqual(["poll-exception"]);
    expect(await codes(h.start())).toEqual(["poll-exception"]);
  });

  it("sends nothing more once it breaks after uploading part of a sealed set", async () => {
    const h = harness();
    const { productLineId, setId, setName } = selection();
    h.next.staging = () => envelope({ ...sealed, productLineId, setNameId: setId, searchName: setName });
    // Catalog takes the one part, then asks for a pause at the manifest, which cannot be stored.
    h.reply.answer = () =>
      h.answers.length === 1
        ? Response.json({ kind: "part", partIndex: 0 })
        : new Response(null, { status: 503, headers: { "Retry-After": "600" } });
    h.refusePairingWriteOnce();
    const worker = h.start({
      sealedProducts: async (request) =>
        response(request.endpoint === "search" ? page(0, 1) : { ...detail(), productId: request.productId }),
    });
    await worker.pollObservations();
    // Catalog refuses a failure after a part, so it closes the job when the attempt runs out.
    expect(h.answers.map(({ body }) => (body as { kind?: string }).kind ?? "part")).toEqual(["part", "complete"]);
    expect(await codes(h.start())).toEqual(["dispatch-exception"]);
  });

  it("is not carried over to a new pairing", async () => {
    const h = harness();
    h.next.staging = () => envelope(setNames);
    const worker = h.start();
    h.dispatch.mockImplementationOnce(async () => {
      await worker.receive({ action: "pair", environment: "staging", grant: grants.production }, popup, "test");
      throw new Error(secret);
    });
    await worker.pollObservations();
    expect(await codes(worker)).toEqual([]);
    expect(h.answers).toEqual([]);
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-exception"]);
    await worker.receive({ action: "unpair", environment: "staging" }, popup, "test");
    expect(await codes(worker)).toEqual([]);
  });
});

describe("an answer Catalog never records", () => {
  it("is recorded when Catalog refuses it", async () => {
    const h = harness();
    h.next.staging = () => envelope(setNames);
    h.reply.answer = () => Response.json({ code: "observation-request-closed" }, { status: 409 });
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-refused"]);
  });

  it("is recorded when Catalog cannot be reached", async () => {
    const h = harness();
    h.next.staging = () => envelope(setNames);
    h.reply.answer = () => {
      throw new TypeError(secret);
    };
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-unavailable"]);
    expect(h.answers).toHaveLength(2);
  });

  it("is recorded when the work outlasted its request", async () => {
    const h = harness();
    h.next.staging = () => envelope({ ...setNames, expiresAt: new Date(Date.now() + 200).toISOString() });
    h.dispatch.mockImplementationOnce(async (_environment, _request, post) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await post(JSON.stringify({ failure: "provider-request-failed" }));
    });
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker)).toEqual(["dispatch-expired"]);
    expect(h.answers).toEqual([]);
  });
});

describe("a mixed result", () => {
  it("records one environment's failure while the other finishes its work", async () => {
    const h = harness(["staging", "production"]);
    const waiting = [setNames];
    h.next.staging = () => envelope(setNames);
    h.next.production = () => envelope(waiting.shift() ?? null);
    h.dispatch.mockImplementation(async (environment, _request, post) => {
      if (environment === "staging") throw new Error(secret);
      await post(JSON.stringify({ contractVersion: 1 }));
    });
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker, "staging")).toEqual(["dispatch-exception"]);
    expect(await codes(worker, "production")).toEqual([]);
    expect(h.answers).toContainEqual({ environment: "production", body: { contractVersion: 1 } });
    // Production went on to its next request; staging's failure asked for nothing more.
    expect(h.polls.filter((environment) => environment === "production")).toHaveLength(2);
    expect(h.polls.filter((environment) => environment === "staging")).toHaveLength(1);
  });

  it("keeps both environments' failures, and a poll failure beside a dispatch failure", async () => {
    const h = harness(["staging", "production"]);
    h.next.staging = () => envelope(setNames);
    h.next.production = () => new Response(null, { status: 503 });
    h.dispatch.mockRejectedValueOnce(new Error(secret));
    const worker = h.start();
    await worker.pollObservations();
    expect(await codes(worker, "staging")).toEqual(["dispatch-exception"]);
    expect(await codes(worker, "production")).toEqual(["poll-unavailable"]);
    h.next.staging = () => new Response(null, { status: 503 });
    await worker.pollObservations();
    expect(await codes(worker, "staging")).toEqual(["dispatch-exception", "poll-unavailable"]);
  });
});

it("stores and sends codes only, and leaves the pairing record in its released form", async () => {
  const h = harness();
  h.next.staging = () => envelope(setNames);
  h.dispatch.mockRejectedValueOnce(new Error(secret));
  const worker = h.start();
  await worker.pollObservations();
  expect(h.stored.get(operatorFailureKey("staging"))).toEqual({
    schemaVersion: 1,
    profileRevision: 0,
    failures: [{ code: "dispatch-exception", at: expect.any(String) }],
  });
  // An older extension reads the pairing record strictly, so the failures live beside it.
  expect(h.stored.get(operatorRecordKey("staging"))).toEqual({
    ...emptyOperatorRecord("staging"),
    grant: grants.staging,
    state: "idle",
  });
  const kept = JSON.stringify([h.stored.get(operatorFailureKey("staging")), h.answers, await statusOf(worker)]);
  expect(kept).not.toMatch(/synthetic-secret|provider\.invalid|https?:/);
  expect(kept).not.toContain(grants.staging);
  expect(kept).not.toContain(setNames.requestId);
});

it.each([
  ["another version", { schemaVersion: 2, profileRevision: 0, failures: [] }],
  ["free text", { schemaVersion: 1, profileRevision: 0, failures: [{ code: secret, at: "2026-11-01T00:00:00.000Z" }] }],
  [
    "an extra field",
    {
      schemaVersion: 1,
      profileRevision: 0,
      failures: [{ code: "poll-refused", at: "2026-11-01T00:00:00.000Z", url: secret }],
    },
  ],
])("ignores a stored failure record with %s and keeps working", async (_label, record) => {
  const h = harness();
  h.stored.set(operatorFailureKey("staging"), record);
  const worker = h.start();
  expect(await statusOf(worker)).toMatchObject({ paired: true, state: "idle", failures: [] });
  await worker.pollObservations();
  expect(h.polls).toEqual(["staging"]);
});
