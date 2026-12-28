import { describe, expect, it, vi } from "vitest";
import { createGuestSavedListRoutes, createSavedListRoutes } from "./route";
import { Hono } from "hono";
import type { CollectionsApiEnv } from "../../../api";
import type { SavedListAnalyticsRecorder } from "./analytics-telemetry";
import { savedListAnalyticsValues, savedListAnalyticsKeys } from "./analytics-telemetry";
import { additionAnalytics } from "./analytics-telemetry";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createSavedListRuntime } from "./runtime";
import { createSavedListDiscoveryRuntime } from "./discovery-runtime";
import { SavedListDiscoveryError } from "./discovery-runtime";
import { SavedListAuthorizationError, SavedListIdempotencyConflictError } from "./runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { attachWriteConsistencyMiddleware } from "@chase-sets/bounded-context-runtime";
import {
  attachResponseMetadata,
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  decodeCommitReceipt,
  getMutationResultCommandReceipt,
} from "@chase-sets/http/responses";

function typedId(prefix: string, value: number) {
  return `${prefix}_01K0A${String(value).padStart(21, "0")}`;
}

function additionApp(addProduct: ReturnType<typeof vi.fn>, recorder?: SavedListAnalyticsRecorder) {
  return accountApp({ addProduct }, recorder);
}

function accountApp(services: Record<string, unknown>, recorder?: SavedListAnalyticsRecorder) {
  const app = new Hono<CollectionsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", { accountId: "acc_synthetic", permissions: ["accounts.view"] });
    c.set("context", {
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_owner", forAccountId: "acc_synthetic" },
    } as CollectionsApiEnv["Variables"]["context"]);
    await next();
  });
  attachWriteConsistencyMiddleware(app, [{ mountPath: "/account" }], [], { enabled: false });
  app.route("/", createSavedListRoutes(services as never, recorder));
  return app;
}

const additionRequest = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    destination: {
      kind: "new",
      listId: typedId("svl", 1),
      createCommandId: typedId("slc", 1),
      title: "synthetic_private_marker_7137",
    },
    addCommandId: typedId("slc", 2),
    lineId: typedId("sll", 1),
    product: { catalogItemId: "cit_synthetic", productId: "prd_synthetic", selectedOptions: [] },
    trackedQuantity: 7137,
    sourceSurface: "search",
  }),
};

function additionResult(replayed = false, status = "added", count = 5, created = true) {
  return {
    response: {
      command: {
        receipt: {
          outcome: "line-changes-applied",
          replayed,
          lineResults: [{ status: status === "added" ? "added" : "merged" }],
        },
        savedList: { lines: Array.from({ length: count }, () => ({ note: "synthetic_private_marker_7137" })) },
      },
      listId: typedId("svl", 1),
      title: "synthetic_private_marker_7137",
      lineStatus: status,
      alreadyClaimed: false,
      analyticsLabel: "saved-list.added",
    },
    ...(created ? { createReceipt: { outcome: "created", replayed: false } } : {}),
  };
}

describe("Saved List discovery routes", () => {
  it("analytics-real-addition-receipts and analytics-real-four-to-five use genuine create/add receipts", async () => {
    const store = createInMemoryEventStore();
    const productCatalog = {
      resolveProduct: async (selection: unknown) => ({ availability: "active" as const, product: selection }),
    };
    const savedLists = createSavedListRuntime({
      eventStore: store.eventStore,
      productCatalog: productCatalog as never,
      clock: () => "2026-07-13T12:00:00.000Z",
    });
    const discovery = createSavedListDiscoveryRuntime({
      db: { query: vi.fn(async () => ({ rows: [] })) } as unknown as PgQueryable,
      savedLists,
      productCatalog: productCatalog as never,
    });
    const events: Record<string, string>[] = [];
    const app = additionApp(discovery.addProduct as never, {
      record: (item) => {
        events.push(item);
      },
    });
    const send = (
      index: number,
      destination: "new" | "existing" = "existing",
      command = typedId("slc", index),
      product = index,
    ) =>
      app.request("/account/list-additions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          destination:
            destination === "new"
              ? {
                  kind: "new",
                  listId: typedId("svl", 2),
                  createCommandId: typedId("slc", 100),
                  title: "synthetic_private_marker_7137",
                }
              : { kind: "existing", listId: typedId("svl", 2) },
          addCommandId: command,
          lineId: typedId("sll", index),
          product: {
            catalogItemId: `cat_${product}`,
            productId: `cat_${product}::condition:near-mint`,
            selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
          },
          trackedQuantity: 7137,
          sourceSurface: "search",
        }),
      });
    const beforeFirst = store.allEvents.length;
    const first = await send(1, "new");
    const firstEvents = store.allEvents.slice(beforeFirst);
    const firstPosition = firstEvents.at(-1)!.globalPosition;
    expect(first.status, await first.clone().text()).toBe(200);
    const firstBody = attachResponseMetadata(await first.json(), first);
    expect(decodeCommitReceipt(first.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER))).toEqual([
      {
        sourceContextName: "collections",
        eventIds: firstEvents.map((event) => event.eventId),
        maxGlobalPosition: firstPosition,
      },
    ]);
    expect(first.headers.get("Chase-Sets-Commit-Position")).toBe(firstPosition);
    expect(getMutationResultCommandReceipt(firstBody)).toMatchObject({
      mode: "eventual",
      commitPositions: decodeCommitReceipt(first.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER)),
    });
    expect(first.headers.get("Chase-Sets-Consistency")).toBe("eventual");
    expect(first.headers.get("Chase-Sets-Commit-Event-Ids")).toBe(
      decodeCommitReceipt(first.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER))?.[0]?.eventIds.join(","),
    );
    expect(events.map((item) => item.event)).toEqual(["list_created", "product_added"]);
    expect(Object.keys(firstBody).sort()).toEqual(
      ["alreadyClaimed", "analyticsLabel", "command", "lineStatus", "listId", "title"].sort(),
    );
    const beforeExisting = store.allEvents.length;
    const existing = await send(2);
    const existingEvents = store.allEvents.slice(beforeExisting);
    const existingPosition = existingEvents.at(-1)!.globalPosition;
    expect(existing.status).toBe(200);
    expect(decodeCommitReceipt(existing.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER))).toEqual([
      {
        sourceContextName: "collections",
        eventIds: existingEvents.map((event) => event.eventId),
        maxGlobalPosition: existingPosition,
      },
    ]);
    expect(existing.headers.get("Chase-Sets-Commit-Position")).toBe(existingPosition);
    expect(existing.headers.get("Chase-Sets-Consistency")).toBe("eventual");
    expect(getMutationResultCommandReceipt(attachResponseMetadata(await existing.json(), existing))).toMatchObject({
      mode: "eventual",
      commitPositions: decodeCommitReceipt(existing.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER)),
    });
    expect(events.map((item) => item.event)).toEqual(["list_created", "product_added", "product_added"]);
    for (let index = 3; index <= 6; index += 1) {
      const before = events.length;
      expect((await send(index)).status).toBe(200);
      expect(events.slice(before).map((item) => item.event)).toEqual(
        index === 5 ? ["product_added", "first_five_lines"] : ["product_added"],
      );
    }
    const beforeMerge = events.length;
    expect((await send(7, "existing", typedId("slc", 101), 6)).status).toBe(200);
    expect(events.slice(beforeMerge).map((item) => item.event)).toEqual(["product_added"]);
    const beforeReplay = events.length;
    const exactReplay = await send(5);
    expect(exactReplay.status).toBe(200);
    expect(exactReplay.headers.get("Chase-Sets-Commit-Receipt")).toBeNull();
    expect(exactReplay.headers.get("Chase-Sets-Consistency")).toBeNull();
    expect(await exactReplay.json()).toMatchObject({ command: { receipt: { replayed: true } } });
    expect(events).toHaveLength(beforeReplay);
    const beforeCreateReplay = events.length;
    expect((await send(8, "new", typedId("slc", 102))).status).toBe(200);
    expect(events.slice(beforeCreateReplay).map((item) => item.event)).toEqual(["product_added"]);
    expect(events.filter((item) => item.event === "first_five_lines")).toHaveLength(1);
    expect(events.filter((item) => item.event === "list_created")).toHaveLength(1);
    const replayedAdd = await savedLists.applyLineChanges(
      {
        commandId: typedId("slc", 6) as never,
        listId: typedId("svl", 2) as never,
        ownerAccountId: "acc_synthetic" as never,
        expectedVersion: 6,
        operations: [
          {
            operationId: "discovery-add",
            kind: "add",
            lineId: typedId("sll", 6) as never,
            product: {
              catalogItemId: "cat_6" as never,
              productId: "cat_6::condition:near-mint" as never,
              selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
            },
            trackedQuantity: 7137,
          },
        ],
      },
      { tenantId: "tnt_test", audit: { performedByUserId: "usr_owner", forAccountId: "acc_synthetic" } } as never,
    );
    expect(replayedAdd.receipt.replayed).toBe(true);
    expect(additionAnalytics({ command: replayedAdd, lineStatus: "added" } as never, "search")).toEqual([]);
    for (const item of events) {
      expect(Object.keys(item).sort()).toEqual(["event", ...Object.keys(savedListAnalyticsValues)].sort());
      for (const [key, values] of Object.entries(savedListAnalyticsValues)) {
        expect([...values, "none", "invalid"]).toContain(item[key]);
        if (
          !(savedListAnalyticsKeys[item.event as keyof typeof savedListAnalyticsKeys] as readonly string[]).includes(
            key,
          )
        )
          expect(item[key]).toBe("none");
      }
      expect(JSON.stringify(item)).not.toContain("7137");
      expect(
        [
          "listId",
          "lineId",
          "commandId",
          "catalogItemId",
          "productId",
          "accountId",
          "verifier",
          "secret",
          "note",
          "tag",
          "trackedQuantity",
          "unitEstimateAmount",
          "estimatedValueAmount",
          "estimatedTotalAmount",
          "estimatedValueBand",
          "estimatedTotalBand",
          "lowAmount",
          "highAmount",
        ].filter((key) => Object.hasOwn(item, key)),
      ).toEqual([]);
    }
  });
  it("analytics-response-identity preserves addition response without a port and records new, existing and merged paths", async () => {
    for (const [created, status, expected] of [
      [true, "added", ["list_created", "product_added", "first_five_lines"]],
      [false, "added", ["product_added", "first_five_lines"]],
      [false, "merged", ["product_added"]],
    ] as const) {
      const result = additionResult(false, status, status === "merged" ? 4 : 5, created);
      const baseline = await additionApp(vi.fn().mockResolvedValue(result)).request(
        "/account/list-additions",
        additionRequest,
      );
      const record = vi.fn();
      const observed = await additionApp(vi.fn().mockResolvedValue(result), { record }).request(
        "/account/list-additions",
        additionRequest,
      );
      expect([observed.status, await observed.text(), [...observed.headers]]).toEqual([
        baseline.status,
        await baseline.text(),
        [...baseline.headers],
      ]);
      expect(Object.keys(result.response).sort()).toEqual(
        ["alreadyClaimed", "analyticsLabel", "command", "lineStatus", "listId", "title"].sort(),
      );
      expect(record.mock.calls.map(([item]) => item.event)).toEqual(expected);
      expect(record.mock.calls.every(([item]) => item.surface === "search")).toBe(true);
    }
  });

  it("does not record an identical replayed command through the handler", async () => {
    const addProduct = vi.fn().mockResolvedValueOnce(additionResult()).mockResolvedValueOnce(additionResult(true));
    const record = vi.fn();
    const app = additionApp(addProduct, { record });
    await app.request("/account/list-additions", additionRequest);
    await app.request("/account/list-additions", additionRequest);
    expect(record).toHaveBeenCalledTimes(3);
  });
  it("records nothing for a pre-mapping addition error", async () => {
    const record = vi.fn();
    const response = await additionApp(vi.fn().mockRejectedValue(new Error("unavailable")), { record }).request(
      "/account/list-additions",
      additionRequest,
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(record).not.toHaveBeenCalled();
  });

  it.each(["throw", "reject"])("keeps status, body and headers when addition recorder %ss", async (failure) => {
    const result = additionResult();
    const baseline = await additionApp(vi.fn().mockResolvedValue(result)).request(
      "/account/list-additions",
      additionRequest,
    );
    const record =
      failure === "throw"
        ? () => {
            throw new Error("synthetic_private_marker_7137");
          }
        : () => Promise.reject(new Error("synthetic_private_marker_7137"));
    const observed = await additionApp(vi.fn().mockResolvedValue(result), { record }).request(
      "/account/list-additions",
      additionRequest,
    );
    expect([observed.status, await observed.text(), [...observed.headers]]).toEqual([
      baseline.status,
      await baseline.text(),
      [...baseline.headers],
    ]);
  });
  it("localizes signed-out access failures without revealing account or List data", async () => {
    const app = createSavedListRoutes({ listRecent: vi.fn() } as never);
    const response = await app.request("http://collections.test/account/lists/recent");
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "authentication_required", message: "Sign in to manage Saved Lists." },
    });
  });

  it("requires the opaque anonymous owner for guest capture", async () => {
    const app = createGuestSavedListRoutes({ createAnonymousIntent: vi.fn() } as never);
    const response = await app.request("http://collections.test/saved-list-intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "anonymous_saved_list_required",
        message: "This Saved List addition is no longer available. Save the Product again.",
      },
    });
  });
});

describe("Saved List request boundaries", () => {
  const additionBody = JSON.parse(additionRequest.body) as Record<string, unknown>;
  const claimBody = {
    destination: { kind: "existing", listId: typedId("svl", 1) },
    trackedQuantity: 1,
    sourceSurface: "search",
  };
  const captureBody = {
    sourcePath: "/search",
    sourceSurface: "search",
    product: additionBody.product,
    productSummary: "Card",
  };
  const post = (body: string): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", "x-collections-anonymous-saved-list-id": "anon_owner" },
    body,
  });
  const malformedIds = ["", "svl_synthetic", "other", `svl_${"a".repeat(26)}`, `${typedId("svl", 1)}-x`, null, 7, {}];

  it.each(malformedIds)("refuses a destination List id of %j before calling a service", async (listId) => {
    const addProduct = vi.fn();
    const claimAnonymousIntent = vi.fn();
    const app = accountApp({ addProduct, claimAnonymousIntent });
    for (const destination of [
      { kind: "existing", listId },
      { kind: "new", listId, createCommandId: typedId("slc", 1), title: "List" },
    ]) {
      const addition = await app.request(
        "/account/list-additions",
        post(JSON.stringify({ ...additionBody, destination })),
      );
      const claim = await app.request(
        "/account/saved-list-intents/sli_1/claim",
        post(JSON.stringify({ ...claimBody, destination })),
      );
      for (const response of [addition, claim]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "invalid-request" } });
      }
    }
    expect(addProduct).not.toHaveBeenCalled();
    expect(claimAnonymousIntent).not.toHaveBeenCalled();
  });

  it.each(["", "sll_1", typedId("svl", 1), null, 7])("refuses a line id of %j", async (lineId) => {
    const addProduct = vi.fn();
    const response = await additionApp(addProduct).request(
      "/account/list-additions",
      post(JSON.stringify({ ...additionBody, lineId })),
    );
    expect(response.status).toBe(400);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "slc_",
    "slc_synthetic",
    typedId("sll", 1),
    `slc_${"a".repeat(26)}`,
    `${typedId("slc", 1)}-x`,
    ` ${typedId("slc", 1)}`,
    `slc_${"0".repeat(300)}`,
    null,
    7,
    {},
  ])("refuses a command id of %j before calling a service", async (commandId) => {
    const service = vi.fn();
    const app = accountApp({ addProduct: service, claimAnonymousIntent: service });
    const destination = { ...(additionBody.destination as object), createCommandId: commandId };
    for (const [path, body] of [
      ["/account/list-additions", { ...additionBody, addCommandId: commandId }],
      ["/account/list-additions", { ...additionBody, destination }],
      ["/account/saved-list-intents/sli_1/claim", { ...claimBody, destination }],
    ] as const) {
      const response = await app.request(path, post(JSON.stringify(body)));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid-request" } });
    }
    expect(service).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", "7", "{", ""])("answers 400 for a request body of %j", async (body) => {
    const service = vi.fn();
    const app = accountApp({ addProduct: service, claimAnonymousIntent: service });
    const guest = createGuestSavedListRoutes({ createAnonymousIntent: service } as never);
    expect((await app.request("/account/list-additions", post(body))).status).toBe(400);
    expect((await app.request("/account/saved-list-intents/sli_1/claim", post(body))).status).toBe(400);
    expect((await guest.request("/saved-list-intents", post(body))).status).toBe(400);
    expect(service).not.toHaveBeenCalled();
  });

  it("answers 400 for text the database cannot store", async () => {
    const service = vi.fn();
    const app = accountApp({ addProduct: service, claimAnonymousIntent: service, prepareAnonymousClaim: service });
    const guest = createGuestSavedListRoutes({ createAnonymousIntent: service } as never);
    expect(
      (
        await app.request("/account/saved-list-intents/sli%00", {
          headers: { "x-collections-anonymous-saved-list-id": "anon_owner" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await app.request("/account/saved-list-intents/sli%00/claim", post(JSON.stringify(claimBody)))).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          "/account/list-additions",
          post(JSON.stringify({ ...additionBody, addCommandId: "slc_\u0000" })),
        )
      ).status,
    ).toBe(400);
    for (const change of [{ sourcePath: "/search\u0000" }, { productSummary: "Card\u0000" }]) {
      expect(
        (await guest.request("/saved-list-intents", post(JSON.stringify({ ...captureBody, ...change })))).status,
      ).toBe(400);
    }
    expect(service).not.toHaveBeenCalled();
  });

  const calls = (error: Error) => {
    const service = vi.fn().mockRejectedValue(error);
    const app = accountApp({ addProduct: service, claimAnonymousIntent: service, prepareAnonymousClaim: service });
    const guest = createGuestSavedListRoutes({ createAnonymousIntent: service } as never);
    return Promise.all([
      app.request("/account/list-additions", additionRequest),
      app.request("/account/saved-list-intents/sli_1/claim", post(JSON.stringify(claimBody))),
      app.request("/account/saved-list-intents/sli_1", {
        headers: { "x-collections-anonymous-saved-list-id": "anon_owner" },
      }),
      guest.request("/saved-list-intents", post(JSON.stringify(captureBody))),
    ]);
  };

  it("answers 500 without details when a service fails for a reason other than the request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const response of await calls(new Error("synthetic_database_failure"))) {
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("synthetic_database_failure");
    }
    vi.restoreAllMocks();
  });

  it.each([
    [new SavedListAuthorizationError(), 400],
    [new SavedListIdempotencyConflictError("slc_used" as never), 400],
    [new SavedListDiscoveryError("list-not-found", "Saved List was not found."), 404],
    [new SavedListDiscoveryError("catalog-unavailable", "Catalog is unavailable."), 503],
  ])("keeps the answer for %s", async (error, status) => {
    for (const response of await calls(error)) expect(response.status).toBe(status);
  });
});
