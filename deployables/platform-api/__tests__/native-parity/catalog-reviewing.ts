import type { JsonObject } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { bothAtOnce, changing } from "./catalog-changes";
import { told, unreadable } from "./catalog-decisions";
import { item, words } from "./catalog-fixtures";
import type { Answers } from "./compare";
import { sides, type Side } from "./databases";

const admin = "platform admin";
const all = "/source-observations";
const candidates = `${all}/admin/merge-candidates`;
const jobs = `${all}/merge-candidate-bulk-jobs`;
const version = { reason: "a", expectedVersion: 1 };

const member = (name: string, providerKey: string, externalKey: string) => ({
  observationId: `obs_${name}`,
  syncRunId: null,
  providerKey,
  externalKey,
  sourceRecordHash: "h",
  sourceProfileKey: "cards",
  sourceProfileVersion: "v1",
  sourceMappingFingerprint: "f",
  observedAt: "2026-01-02T03:04:05.678Z",
  addedAt: "2026-01-02T03:04:06.678Z",
});
const known = (fieldPath: string, value: unknown, name: string, more = {}) => ({
  fieldPath,
  value,
  observationId: `obs_${name}`,
  providerKey: "tcgdex",
  sourceProfileKey: "cards",
  sourceProfileVersion: "v1",
  confidence: "exact",
  evidence: { zeta: 1.0, alpha: null },
  ...more,
});
const conflict = (code: string, severity: string, more = {}) => ({
  code,
  severity,
  message: "Two providers disagree.",
  fieldPath: null,
  observationIds: ["obs_b", "obs_a"],
  existingValue: { b: 1, a: 1e21 },
  proposedValue: null,
  ...more,
});

/** What providers say of one card: a card of its own each, and a product of the third. */
const snapshot = (n: number | string, more = {}) => ({
  identityFingerprint: `review-${n}`,
  syncRunIds: ["run_b", "run_a"],
  identity: {
    scopeRecordId: "csr_review",
    collectorNumber: String(n),
    languageCode: "en",
    productForm: "card",
    variantKey: null,
    barcode: null,
    setName: "kept as it is",
  },
  membership: [
    member("a", "tcgdex", "base-1"),
    member("b", "scryfall", "Base:1"),
    member("\u00e9", "tcgplayer", "sku:1"),
  ],
  matches: { catalogItemId: item.kept, productIds: ["prd_1", "prd_0"] },
  proposedCatalogItemFacts: { name: words, setName: "Base", hp: 120.0, tags: ["b", "a"] },
  proposedExternalCatalogItemReferences: [
    { providerKey: "tcgdex", externalKey: "base-1" },
    { providerKey: "scryfall", externalKey: "base:1" },
  ],
  proposedExternalProductReferences: [
    {
      providerKey: "tcgplayer",
      externalKey: "sku:1",
      selectedOptions: [{ dimensionId: "dim_1", optionId: "opt_1" }],
      reviewEvidence: { source: "a", "1": true },
    },
  ],
  conflicts: [conflict("set", "warning")],
  warnings: [{ code: "w", message: "m", fieldPath: "name", observationIds: ["obs_a"] }],
  fieldProvenance: [
    known("catalogItem.name", words, "a"),
    known("catalogItem.setName", "Base", "a"),
    known("catalogItem.setName", "Base Set", "b", { confidence: "candidate" }),
    known("catalogItem.hp", 120, "\u00e9"),
  ],
  promotionIntent: "create-catalog-item",
  ...more,
});
const stream = (n: number | string) => `catalog.merge-candidate-cmc_review_${n}`;
type Told = readonly [kind: string, payload: Record<string, unknown>];

/** A candidate, and what became of it since. */
const proposed = (bench: Bench, n: number | string, more = {}, since: readonly Told[] = []) => {
  const conflicts = (more as { conflicts?: readonly { severity: string }[] }).conflicts ?? [];
  const events: readonly Told[] = [
    [
      "created",
      {
        candidateId: `cmc_review_${n}`,
        status: conflicts.some(({ severity }) => severity === "blocking") ? "has-conflicts" : "ready",
        snapshot: snapshot(n, more),
        createdAt: "2026-01-02T03:04:07.678Z",
      },
    ],
    ...since,
  ];
  return told(
    bench,
    stream(n),
    events.map(([kind, payload]) => [`catalog.merge-candidate.${kind}`, payload as JsonObject] as const),
  );
};

/** What an operator decides about one candidate. */
export async function candidate(bench: Bench) {
  const change = changing(bench);
  const decide = (
    n: number | string,
    action: string,
    status: number,
    body: unknown,
    more?: Parameters<typeof change>[4],
  ) =>
    change(
      `candidate ${n}, ${action} ${JSON.stringify(body)}`,
      status,
      ["POST", `${candidates}/cmc_review_${n}/${action}`],
      body,
      more,
    );
  const actions = ["promote", "split", "update", "ignore", "defer"] as const;
  await proposed(bench, 1);
  await everyCaller(
    bench,
    "catalog.manage",
    actions.map((action) => ["POST", `${candidates}/cmc_review_1/${action}`, 400] as const),
  );
  for (const action of actions)
    for (const body of ["{", "", "null", "[]", { reason: " \n" }, { reason: 7 }, { reason: ["a"], expectedVersion: 1 }])
      await decide(1, action, 400, body);
  for (const action of ["promote", "split", "update"])
    for (const expectedVersion of [undefined, null, "1", 1.5, -1, 9007199254740992, [1]])
      await decide(1, action, 400, { reason: "a", expectedVersion });
  for (const splitObservationIds of [undefined, [], "obs_a", [" "], ["obs_a", ""], ["obs_a", 7]])
    await decide(1, "split", 400, { ...version, splitObservationIds });
  for (const edit of [
    undefined,
    null,
    [],
    { promotionIntent: "delete" },
    { promotionIntent: null },
    { catalogItemId: 1 },
    { productIds: "prd_1" },
    { productIds: ["prd_1", null] },
    { factOverrides: {} },
    { factOverrides: [{ key: "name" }] },
    { factOverrides: ["name"] },
    { droppedExternalCatalogItemReferenceIndexes: [-1] },
    { droppedExternalProductReferenceIndexes: [0.5] },
    { droppedExternalProductReferenceIndexes: null },
  ])
    await decide(1, "update", 400, { ...version, edit });
  for (const [action, more] of [
    ["promote", {}],
    ["split", { splitObservationIds: ["obs_a"] }],
    ["update", { edit: {} }],
  ] as const) {
    for (const expectedVersion of [0, 2]) await decide(1, action, 409, { reason: "a", expectedVersion, ...more });
    await decide(1, action, 409, { reason: "a", expectedVersion: 7, ...more }, { door: "back" });
  }

  await decide(1, "defer", 200, { reason: ` ${words} `, expectedVersion: "not looked at" });
  await decide(1, "defer", 200, { reason: "again" }, { door: "back" });
  await decide(1, "update", 200, {
    reason: "a",
    expectedVersion: 3.0,
    edit: {
      promotionIntent: "link-existing-catalog-item",
      catalogItemId: ` ${item.plain} `,
      productIds: [" prd_2", "prd_1", "", "prd_2"],
      factOverrides: [
        { key: " name ", value: "" },
        { key: "setName", value: " Base Set " },
        { key: "setName", value: "Base Set 2", more: 1 },
      ],
      droppedExternalCatalogItemReferenceIndexes: [1, 1, 9],
      droppedExternalProductReferenceIndexes: [],
      unknown: true,
    },
  });
  await decide(1, "update", 200, { reason: "a", expectedVersion: 4, edit: { catalogItemId: null } }, { door: "back" });
  await decide(1, "update", 200, { reason: "a", expectedVersion: 5, edit: {} });
  for (const key of ["hp", "tags", "nothing", " ", "toString"])
    await decide(1, "update", 400, { reason: "a", expectedVersion: 6, edit: { factOverrides: [{ key, value: "a" }] } });
  await decide(1, "promote", 200, { reason: "a", expectedVersion: 6 });
  for (const [action, more] of [
    ["promote", { expectedVersion: 7 }],
    ["update", { expectedVersion: 7, edit: {} }],
    ["split", { expectedVersion: 7, splitObservationIds: ["obs_a"] }],
    ["ignore", {}],
    ["defer", {}],
  ] as const)
    await decide(1, action, 400, { reason: "a", ...more });

  const torn = { conflicts: [conflict("name", "blocking"), conflict("set", "warning")] };
  await proposed(bench, 2, torn);
  await decide(2, "promote", 400, version);
  const chosen = { conflictCode: " name ", reason: " seen ", observationIds: [" obs_b", "obs_a", "obs_b"] };
  await decide(2, "promote", 400, { ...version, conflictResolutions: [{ ...chosen, conflictCode: "set" }] });
  await decide(2, "promote", 400, { ...version, conflictResolutions: [{ ...chosen, reason: " " }] });
  await decide(2, "promote", 400, { ...version, conflictResolutions: { 0: chosen } });
  await decide(2, "update", 200, { ...version, edit: {}, conflictResolutions: [] });
  await decide(2, "promote", 200, {
    reason: "a",
    expectedVersion: 2,
    conflictResolutions: [
      { ...chosen, chosenValue: { b: [1.0, 1e-7], a: "\u2028" }, fieldPath: " name ", unknown: 1 },
      { ...chosen, conflictCode: "other", fieldPath: null, observationIds: [] },
    ],
  });

  await proposed(bench, 3);
  for (const ids of [["obs_c"], ["obs_a", "obs_c"], ["OBS_A"]])
    await decide(3, "split", 400, { ...version, splitObservationIds: ids });
  await decide(3, "split", 400, { ...version, splitObservationIds: ["obs_a", "obs_b", "obs_\u00e9"] });
  await decide(3, "split", 200, { ...version, splitObservationIds: [" obs_\u00e9 ", "obs_\u00e9"] });
  await decide("3__split__obs", "defer", 200, { reason: "a" });
  await decide(3, "split", 200, { reason: "a", expectedVersion: 2, splitObservationIds: ["obs_b"] }, { door: "back" });
  await proposed(bench, 4, { proposedExternalCatalogItemReferences: [] });
  await decide(4, "split", 400, { ...version, splitObservationIds: ["obs_a"] });
  await decide(4, "ignore", 200, { reason: "a", conflictResolutions: [{ ...chosen, chosenValue: null }] });
  await decide(4, "defer", 400, { reason: "a" });

  const audit = { reason: "earlier" };
  for (const [n, action, status, since] of [
    [10, "promote", 400, [["marked-stale", { reason: "old" }]]],
    [11, "defer", 200, [["superseded", { reason: "old" }]]],
    [12, "defer", 200, [["observation-removed", { observationId: "obs_a", reason: " gone " }]]],
    [13, "ignore", 200, [["observation-added", { member: member("0", "tcgdex", "base-0") }]]],
    [
      14,
      "promote",
      200,
      [
        ["marked-stale", { reason: "old" }],
        ["refreshed", { status: "ready", snapshot: snapshot("14 anew") }],
      ],
    ],
    [15, "promote", 200, [["deferred", { audit }]]],
    [16, "promote", 400, [["ignored", { audit }]]],
  ] as const)
    await proposed(bench, n, {}, since).then(() =>
      decide(n, action, status, { reason: "a", expectedVersion: since.length + 1 }),
    );

  // Where the TypeScript finds no candidate, or cannot take what it is told, it fails.
  const none = `${candidates}/cmc_review_none`;
  for (const [action, more] of [
    ["promote", {}],
    ["split", { splitObservationIds: ["obs_a"] }],
    ["update", { edit: {} }],
  ] as const)
    await unreadable(bench, `none, ${action}`, `${none}/${action}`, { reason: "a", expectedVersion: 0, ...more });
  for (const action of ["ignore", "defer"])
    await change(`none, ${action}`, 400, ["POST", `${none}/${action}`], { reason: "a" });
  await proposed(bench, 5);
  for (const resolution of [null, {}, { ...chosen, reason: 7 }, { ...chosen, fieldPath: 7 }, { conflictCode: "name" }])
    await unreadable(bench, `resolution ${JSON.stringify(resolution)}`, `${candidates}/cmc_review_5/defer`, {
      reason: "a",
      conflictResolutions: [resolution],
    });
  await unreadable(bench, "a reason with a NUL", `${candidates}/cmc_review_5/defer`, { reason: "a\u0000" });
  await decide(5, "defer", 200, { reason: "a" });
}

/** Two decisions about one candidate at once: the later one is told to look again. */
export async function overtaken(bench: Bench) {
  const at = (n: number, action: string, body: unknown) =>
    bench.at(`${candidates}/cmc_review_${n}/${action}`, admin, { method: "POST", body });
  for (const [n, action, more] of [
    [20, "promote", {}],
    [21, "split", { splitObservationIds: ["obs_a"] }],
    [22, "update", { edit: { productIds: [] } }],
    [23, "ignore", {}],
  ] as const) {
    await proposed(bench, n);
    await bothAtOnce(bench, stream(n), at(n, action, { ...version, ...more }));
  }
}

const recorded = (name: string, more = {}) => ({
  observationId: `obs_review_${name}`,
  syncRunId: null,
  providerKey: "tcgdex",
  externalKey: `review-${name}`,
  sourceUrl: "https://provider.example/cards",
  languageCode: "en",
  sourceRecordHash: "h",
  sourceUpdatedAt: null,
  observedAt: "2026-01-02T03:04:05.678Z",
  sourceProfileKey: "cards",
  sourceProfileVersion: "v1",
  sourceMappingFingerprint: "f",
  normalized: { kind: "card", name: `Review ${name}`, setId: "review", setName: "Review" },
  sourcePayload: { id: name },
  ...more,
});

/** An observation is rejected. */
export async function rejected(bench: Bench) {
  const change = changing(bench);
  const kind = "catalog.source-observation.";
  const observed = (name: string, since: readonly Told[] = [], more = {}) =>
    told(bench, `catalog.source-observation-obs_review_${name}`, [
      [`${kind}recorded`, recorded(name, more) as unknown as JsonObject],
      ...since.map(([one, payload]) => [`${kind}${one}`, payload as JsonObject] as const),
    ]);
  const reject = (name: string, status: number, body: unknown, more?: Parameters<typeof change>[4]) =>
    change(
      `${name} rejected for ${JSON.stringify(body)}`,
      status,
      ["POST", `${all}/obs_review_${name}/reject`],
      body,
      more,
    );
  await observed("a");
  await everyCaller(bench, "catalog.manage", [["POST", `${all}/obs_review_a/reject`, 400]]);
  for (const body of ["{", "", "[]", {}, { reason: null }, { reason: " " }, { reason: [] }])
    await reject("a", 400, body);
  await reject("a", 200, { reason: ` ${words} ` });
  await reject("a", 400, { reason: "again" });
  await observed("b");
  await reject("b", 200, { reason: 7 }, { door: "back" });
  await reject("b", 400, { reason: "again" });
  await observed("c", [["changed", recorded("c", { sourceRecordHash: "i" })]]);
  await reject("c", 400, { reason: "a" });
  await observed("d", [["deferred", { reason: "later", reviewStatus: "observed" }]]);
  await reject("d", 200, { reason: ["a", 1] });
  await reject("none", 400, { reason: "a" });
  await unreadable(bench, "rejected by null", `${all}/obs_review_e/reject`, "null");
  await observed("f");
  await bothAtOnce(
    bench,
    "catalog.source-observation-obs_review_f",
    bench.at(`${all}/obs_review_f/reject`, admin, { method: "POST", body: { reason: "a" } }),
  );
  for (const name of ["g", "h", "i"]) await observed(name);
  // Together its records are larger than what a request may hold.
  const large = { ...recorded("j"), sourcePayload: { text: "x".repeat(1_000_000) }, status: "observed" };
  await observed(
    "j",
    Array.from({ length: 12 }, () => ["refreshed", large] as const),
  );
  await reject("j", 200, { reason: "a" });
  await reject("j", 400, { reason: "again" });
}

const jobOf = (answers: Answers, side: Side) => answers[side].json<{ jobId: string }>().jobId;

/** Many observations, or the candidates of a set, are left to the workers. */
export async function many(bench: Bench) {
  const { compare, at, databases } = bench;
  const change = changing(bench);
  const queue = (path: string, status: number, body: unknown, more?: Parameters<typeof change>[4]) =>
    change(`${path} ${JSON.stringify(body)}`, status, ["POST", `${all}/${path}`], body, more);
  await bench.sync();
  await everyCaller(bench, "catalog.manage", [
    ["POST", `${all}/bulk-defer/jobs`, 400],
    ["POST", `${all}/bulk-reject`, 400],
    ["POST", `${all}/bulk-reject/jobs`, 400],
    ["POST", jobs, 400],
    ["POST", `${jobs}/nothing/cancel`, 404],
  ]);
  const observationIds = [" obs_review_g", "obs_review_i", "obs_review_g", "", 7, null];
  for (const path of ["bulk-defer/jobs", "bulk-reject", "bulk-reject/jobs"]) {
    const reason = "a";
    for (const body of ["{", "", "[]", "7"]) await queue(path, 400, body);
    for (const more of [
      {},
      { observationIds: [] },
      { observationIds: "obs_review_g" },
      { scope: {} },
      { scope: { search: " ", status: "", provider: 7 } },
      { scope: "obs_review_g" },
      { scope: { unknown: "a" } },
    ])
      await queue(path, 400, { reason, ...more });
    await queue(path, 202, { reason: ` ${words} `, observationIds });
    await queue(path, 202, { reason, observationIds, scope: { status: "observed" } }, { door: "back" });
    for (const scope of [
      { setId: "review" },
      { expansionId: "review", setId: "nothing" },
      { setId: "review", status: "eligible" },
      { setId: "review", status: "observed" },
      { setId: "review", status: "changed" },
      { status: "rejected" },
      { status: "promoted", provider: "tcgdex" },
      { source: "tcgdex", language: "en", search: " review " },
      { provider: "scryfall", source: "tcgdex" },
      { seriesId: "base" },
      { productLineId: "3" },
      { search: "nothing at all" },
    ])
      await queue(path, 202, { reason, scope });
  }
  for (const reason of [undefined, null, " ", 7, ["a", "b"]]) {
    await queue("bulk-defer/jobs", 202, { reason, observationIds: ["obs_review_g"] });
    await queue("bulk-reject", String(reason ?? "").trim() ? 202 : 400, { reason, observationIds: ["obs_review_g"] });
  }
  await unreadable(bench, "deferred by null", `${all}/bulk-defer/jobs`, "null");

  const scoped = "merge-candidate-bulk-jobs";
  for (const body of [
    "{",
    "null",
    "[]",
    {},
    { kind: "merge-candidate-promote" },
    { kind: "merge-candidate-promote", scopeRecordId: " " },
    { kind: "merge-candidate-promote", scopeRecordId: 7 },
    { kind: "merge-candidate-promote-application-v1", scopeRecordId: "csr_review" },
    { kind: ["merge-candidate-defer"], scopeRecordId: "csr_review" },
  ])
    await queue(scoped, 400, body);
  for (const kind of ["merge-candidate-promote", "merge-candidate-defer"]) {
    await queue(scoped, 202, { kind, scopeRecordId: " csr_review " });
    await queue(scoped, 202, { kind, scopeRecordId: "csr_review", reason: ` ${words} ` }, { door: "back" });
    await queue(scoped, 202, { kind, scopeRecordId: "csr_nothing", reason: 7 });
  }

  const cancel = (name: string, status: number, of: Answers, door: "front" | "back" = "front") =>
    compare.same(
      `cancelled: ${name}`,
      status,
      (side) => at(`${jobs}/${jobOf(of, side)}/cancel`, admin, { method: "POST" }),
      {
        door,
      },
    );
  const onBoth = async (of: Answers, sql: string) => {
    for (const side of sides) await databases.on(side, "catalog").query(sql, [jobOf(of, side)]);
  };
  const table = "catalog_source_observation_bulk_review";
  const open = () =>
    queue(scoped, 202, { kind: "merge-candidate-defer", scopeRecordId: "csr_review", reason: "to cancel" });

  const waiting = await open();
  await cancel("one that waits", 200, waiting);
  await cancel("again", 200, waiting);
  await cancel("again at the other host", 200, waiting, "back");
  const running = await open();
  await onBoth(
    running,
    `UPDATE ${table}_jobs SET status = 'running', started_at = created_at, claim_owner_id = 'worker_1',
      claimed_until = now() + interval '1 minute', progress = progress || '{"phase":"processing","completed":1}'
      WHERE job_id = $1`,
  );
  const ended = (states: string) => `UPDATE ${table}_work_units unit SET state = told.state, result = told.result
    FROM (SELECT unit_id, (ARRAY[${states}])[n] AS state,
        CASE (ARRAY[${states}])[n] WHEN 'queued' THEN NULL ELSE jsonb_build_object('candidateId', unit_id, 'status',
          (ARRAY['deferred', 'skipped-not-eligible', 'failed'])[n], 'catalogItemId', NULL, 'reason', 'a') END AS result
      FROM (SELECT unit_id, row_number() OVER (ORDER BY unit_id) AS n FROM ${table}_work_units WHERE job_id = $1) every
      WHERE n <= 3) told
    WHERE unit.job_id = $1 AND unit.unit_id = told.unit_id`;
  await onBoth(running, ended("'completed', 'skipped', 'queued'"));
  await cancel("one that is under way", 200, running);
  await onBoth(running, ended("'completed', 'skipped', 'failed'"));
  await cancel("whose last unit ended since", 200, running);
  for (const status of ["completed", "failed"]) {
    const over = await open();
    await onBoth(over, `UPDATE ${table}_jobs SET status = '${status}', completed_at = now() WHERE job_id = $1`);
    await cancel(`one that is ${status}`, 409, over);
  }
  const observations = await queue("bulk-defer/jobs", 202, { observationIds: ["obs_review_g"] });
  await cancel("a job about observations", 404, observations);
  await change("cancelled: none", 404, ["POST", `${jobs}/nothing/cancel`]);

  for (const [name, rows, order] of [
    ["review jobs", "jobs", "created_at, job_id"],
    ["events of review jobs", "job_events", "created_at, job_id, sequence"],
    ["units of review jobs", "work_units", "created_at, job_id, unit_id"],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${table}_${rows} row ORDER BY ${order}`;
    compare.note(
      name,
      (await compare.rows(name, (side) => databases.on(side, "catalog"), sql)) > 0 ? null : "are none",
    );
  }
}
