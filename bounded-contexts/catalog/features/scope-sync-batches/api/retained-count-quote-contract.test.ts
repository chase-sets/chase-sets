import type { ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { catalogApiPermissionMiddleware } from "../../../support/request-support/permission-middleware";
import {
  countFingerprint,
  countQueryKey,
  type CountQuote,
  type ScrydexCountEvidence,
  type ScrydexCountQuery,
} from "../domain/count-acquisition";
import { countAccountSlot, createCountStore } from "../read-model/count-store";
import fingerprintVectors from "../tests/count-fingerprint-vectors.json";
import { createScopeSyncCountRuntime } from "./count-runtime";
import { scopeSyncBatchRoutes } from "./route";
import type { ScopeSyncBatchServices } from "./runtime";

const mount = "/api/catalog/scope-sync-batches";
const quoteId = "00000000-0000-4000-8000-000000000001";
const path = `${mount}/counts/quote/${quoteId}`;
const now = "2026-02-06T12:00:00.000Z";
const expiresAt = "2026-02-06T12:15:00.000Z";
const actor: ResolvedActor = {
  roleKey: "platform-admin",
  permissions: ["catalog.view"],
  sessionId: "synthetic-session",
  membershipId: "synthetic-membership",
  tenantId: "tnt_test",
  accountId: "acc_test",
  userId: "usr_test",
};
const owner = countFingerprint({ tenantId: actor.tenantId, account: actor.accountId, user: actor.userId });
const refused = {
  error: {
    code: "count-acquisition-refused",
    message: "Count acquisition is blocked. Redisplay the quote or review retained usage and uncertain spend.",
  },
};

function seal(quote: Omit<CountQuote, "fingerprint">): CountQuote {
  return { ...quote, fingerprint: countFingerprint(quote) };
}

const query: ScrydexCountQuery = {
  environment: "staging",
  accountRevision: "synthetic",
  providerKey: "scrydex",
  productDomain: "one-piece",
  profileKey: "synthetic",
  profileVersion: "1",
  unitKey: "synthetic-cards",
  kind: "cards",
  languageCode: "en",
  parentValue: "synthetic-expansion",
  requestFingerprint: "a".repeat(64),
};
const queryKey = countQueryKey(query);
const expiredQuote = {
  quoteId,
  membershipFingerprint: "synthetic-membership",
  selection: JSON.parse(fingerprintVectors[0]!.input) as unknown,
  authority: { fingerprint: "synthetic-authority", allowed: true, headroom: 12 },
  targets: [{ scopeRecordId: "synthetic-record", query, source: null, blocked: false }],
  plannedCredits: 1,
  cap: 1,
  expiresAt: "2026-02-06T11:59:00.000Z",
  state: "quoted",
} satisfies Omit<CountQuote, "fingerprint">;
const quote = seal(expiredQuote);

function evidence(sourceId: string, overrides: Partial<ScrydexCountEvidence> = {}): ScrydexCountEvidence {
  return {
    query,
    validationKind: "page-1-count",
    sourceId,
    totalCount: 12,
    pageSize: 10,
    returnedPage: 1,
    returnedItemCount: 10,
    observedAt: now,
    expiresAt,
    ...overrides,
  };
}

const old = evidence("synthetic-historical", {
  observedAt: "2026-02-06T11:00:00.000Z",
  expiresAt: "2026-02-06T11:15:00.000Z",
});
const recent = evidence("synthetic-latest", { totalCount: 42 });

type Read = readonly [statement: RegExp, values: readonly unknown[], rows: readonly Record<string, unknown>[]];

function harness(environment = "staging", currentActor: ResolvedActor | null = actor) {
  const reads: Read[] = [];
  const sql = vi.fn(async (statement: string, values: readonly unknown[] = []) => {
    const next = reads.shift();
    expect(next, "only the planned read statements may execute").toBeDefined();
    const [pattern, expectedValues, rows] = next!;
    const normalized = statement.replace(/\s+/g, " ").trim();
    expect(normalized).toMatch(/^SELECT\b/);
    expect(normalized).toMatch(pattern);
    expect(values).toEqual(expectedValues);
    return { rows: [...rows] };
  });
  const forbidden = vi.fn(async () => {
    throw new Error("retained quote reads must not resolve provider profiles, send, or open a write transaction");
  });
  const slot = countAccountSlot(environment, "synthetic");
  const pool = { query: sql as PgQueryable["query"], connect: forbidden } satisfies PgTransactionalPool;
  const count = createScopeSyncCountRuntime({
    pool,
    store: createCountStore(pool, slot, () => now),
    environment,
    accountRevision: "synthetic",
    profiles: { listProfileVersions: forbidden, getActiveProfileVersion: forbidden },
    adapterOptions: { fetch: forbidden },
    now: () => now,
  });
  const app = new Hono<{ Variables: { context: EventStoreContext; actor: ResolvedActor | null } }>();
  app.use("*", async (c, next) => {
    c.set("actor", currentActor);
    if (currentActor) c.set("context", createActorEventStoreContext(currentActor));
    await next();
  });
  app.use("/api/catalog/*", catalogApiPermissionMiddleware);
  app.route(mount, scopeSyncBatchRoutes({ getCountQuote: count.getCountQuote } as ScopeSyncBatchServices));
  return {
    app,
    reads,
    slot,
    finish(expectedReads: number) {
      expect(sql).toHaveBeenCalledTimes(expectedReads);
      expect(reads).toHaveLength(0);
      expect(forbidden).not.toHaveBeenCalled();
    },
  };
}

function quoteRow(f: ReturnType<typeof harness>, payload: unknown = { owner, quote }) {
  f.reads.push([
    /WHERE account_slot=\$1 AND quote_id=\$2 AND event_kind='quoted' LIMIT 1$/,
    [f.slot, quoteId],
    payload === null ? [] : [{ event_id: "synthetic-quote", payload, recorded_at: now }],
  ]);
}

function retainedReads(
  f: ReturnType<typeof harness>,
  {
    historical = old,
    historicalDebit = old.sourceId,
    latest = recent,
    latestDebit = recent.sourceId,
    approvals = "1",
    outcomes = ["complete"],
  }: {
    historical?: ScrydexCountEvidence | null;
    historicalDebit?: string;
    latest?: ScrydexCountEvidence | null;
    latestDebit?: string;
    approvals?: string;
    outcomes?: (string | null)[];
  } = {},
) {
  f.reads.push(
    [
      /WHERE account_slot=\$1 AND quote_id=\$2 AND event_kind='result'$/,
      [f.slot, quoteId],
      historical
        ? [{ query_key: queryKey, debit_id: historicalDebit, payload: { outcome: "complete", evidence: historical } }]
        : [],
    ],
    [
      /WHERE d.account_slot=\$1 AND d.query_key=\$2 AND d.event_kind='debit' ORDER BY d.position DESC LIMIT 1$/,
      [f.slot, queryKey],
      latest ? [{ event_id: latestDebit, result: { outcome: "complete", evidence: latest } }] : [],
    ],
    [/jsonb_agg\(r\.payload->>'outcome'\).*WHERE d.quote_id=\$1/, [quoteId], [{ approvals, outcomes }]],
  );
}

function expectedQuote(source: ScrydexCountEvidence | null, state: CountQuote["state"]) {
  return {
    ...quote,
    selection: JSON.parse(fingerprintVectors[0]!.canonical) as unknown,
    state,
    targets: [{ ...expiredQuote.targets[0], source }],
  };
}

describe("retained count quote port contract", () => {
  it.each(fingerprintVectors)("pins the count fingerprint for $name", ({ input, sha256 }) => {
    expect(countFingerprint(JSON.parse(input))).toBe(sha256);
  });

  it("refuses unauthorized, malformed and capture-marked reads before SQL", async () => {
    for (const [currentActor, status] of [
      [null, 401],
      [{ ...actor, permissions: ["catalog.manage"] }, 403],
      [{ ...actor, roleKey: "seller" }, 403],
    ] as const) {
      const f = harness("staging", currentActor);
      expect((await f.app.request(path)).status).toBe(status);
      f.finish(0);
    }
    const f = harness();
    for (const address of [
      `${mount}/counts/quote/not-a-uuid`,
      `${path}?view=`,
      `${path}?view=other`,
      `${path}?view=preparation&page=2`,
    ]) {
      const response = await f.app.request(address);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "invalid-count-request" } });
    }
    const marked = await f.app.request(path, { headers: { "x-catalog-count-capture": "1" } });
    expect(marked.status).toBe(409);
    expect(marked.headers.get("cache-control")).toBe("no-store");
    expect(await marked.json()).toEqual({ error: { code: "capture-stopped" } });
    f.finish(0);
  });

  it.each([
    ["missing", null],
    ["foreign owner", { owner: "synthetic-foreign", quote }],
    ["invalid stored shape", { owner, quote: { ...quote, extra: true } }],
    ["invalid stored fingerprint", { owner, quote: { ...quote, cap: 2 } }],
    [
      "valid fingerprint for a different quote",
      { owner, quote: seal({ ...expiredQuote, quoteId: "00000000-0000-4000-8000-000000000002" }) },
    ],
  ])("uses one opaque refusal for a %s quote", async (_name, payload) => {
    const f = harness();
    quoteRow(f, payload);
    const response = await f.app.request(path);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refused);
    f.finish(1);
  });

  it.each([
    { ...actor, tenantId: "tnt_other" },
    { ...actor, accountId: "acc_other" },
    { ...actor, userId: "usr_other" },
  ])("binds the retained owner to $tenantId / $accountId / $userId", async (currentActor) => {
    const f = harness("staging", currentActor);
    quoteRow(f);
    const response = await f.app.request(path);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refused);
    f.finish(1);
  });

  it("uses the current same-query latest debit and keeps the expired quote", async () => {
    const f = harness();
    quoteRow(f);
    retainedReads(f);
    const response = await f.app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual(expectedQuote(recent, "complete"));
    f.finish(4);
  });

  it("requires both Catalog permissions and the same origin for a bodyless HEAD", async () => {
    const head = { method: "HEAD", headers: { origin: "http://localhost" } };
    for (const permissions of [["catalog.view"], ["catalog.manage"]]) {
      const limited = harness("staging", { ...actor, permissions });
      const response = await limited.app.request(path, head);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      limited.finish(0);
    }
    const f = harness("staging", { ...actor, permissions: ["catalog.view", "catalog.manage"] });
    for (const headers of [new Headers(), new Headers({ origin: "https://foreign.invalid" })]) {
      const response = await f.app.request(path, { method: "HEAD", headers });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
    }
    quoteRow(f);
    retainedReads(f);
    const response = await f.app.request(path, head);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe("");
    f.finish(4);
  });

  it.each([
    ["stale", { latest: { ...old, sourceId: recent.sourceId } }],
    ["wrong latest debit ID", { latestDebit: "synthetic-unrelated" }],
    ["wrong latest query", { latest: { ...recent, query: { ...query, parentValue: "unrelated" } } }],
  ] as const)("falls back to the quote's older result when the latest source is %s", async (_name, options) => {
    const f = harness();
    quoteRow(f);
    retainedReads(f, options);
    const response = await f.app.request(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expectedQuote(old, "complete"));
    f.finish(4);
  });

  it.each([
    { approvals: "0", outcomes: [], state: "quoted" },
    { approvals: "1", outcomes: [], state: "failed" },
    { approvals: "1", outcomes: ["failed", null], state: "uncertain" },
    { approvals: "1", outcomes: ["failed", "uncertain"], state: "uncertain" },
    { approvals: "1", outcomes: ["failed"], state: "failed" },
  ] as const)(
    "maps retained outcomes $outcomes and approvals $approvals to $state",
    async ({ approvals, outcomes, state }) => {
      const f = harness();
      quoteRow(f);
      retainedReads(f, { latest: null, historicalDebit: "synthetic-unrelated", approvals, outcomes: [...outcomes] });
      const response = await f.app.request(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expectedQuote(null, state));
      f.finish(4);
    },
  );

  it("uses retained staging data for the prep envelope and refuses that view outside staging", async () => {
    const production = harness("production");
    const rejected = await production.app.request(`${path}?view=preparation`);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual(refused);
    production.finish(0);

    const f = harness();
    quoteRow(f);
    retainedReads(f, { latest: null, historical: null, approvals: "0", outcomes: [] });
    f.reads.push(
      [
        /^SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=\$1$/,
        [f.slot],
        [],
      ],
      [
        /recorded_at > \$2::timestamptz\).*AS debits,.*catalog_scope_sync_batches/,
        [f.slot, null],
        [{ debits: "0", reserved: "0" }],
      ],
      [/WHERE a.account_slot=\$1 AND a.event_kind='allocated'/, [f.slot, null, "2026-02-06T11:30:00.000Z"], []],
      [/WHERE a.account_slot=\$1 AND a.event_kind='allocated'/, [f.slot, quoteId, null], []],
      [
        /WHERE d.account_slot=\$1 AND d.quote_id=\$2 AND d.event_kind='debit' ORDER BY d.position LIMIT \$3$/,
        [f.slot, quoteId, 10_001],
        [],
      ],
    );
    const response = await f.app.request(`${path}?view=preparation`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      schemaVersion: "catalog-count-quote-preparation-view/v1",
      quote: expectedQuote(null, "quoted"),
      currentAuthority: {
        readAt: now,
        usageFingerprint: fingerprintVectors[1]!.sha256,
        usageObservedAt: null,
        state: "unknown",
        headroom: null,
      },
      admission: { state: "none", plannedCredits: null, admittedAt: null, endedAt: null },
      debits: {
        status: "complete",
        reason: null,
        readAt: now,
        fingerprint: fingerprintVectors[2]!.sha256,
        rows: [],
      },
    });
    f.finish(9);
  });
});
