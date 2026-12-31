import { seedCatalogProviderIntegrationProfileVersions } from "@chase-sets/catalog/server";
import { atOnce, everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { words } from "./catalog-fixtures";
import { others, own } from "./catalog-observations";
import { readable, type Answer, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";

type Row = Readonly<Record<string, unknown>>;
type Action = "activate" | "clone" | "rollback" | "retire" | "deprecate";
/** The provider and the version in an address, and the query that tells versions of one name apart. */
export type Named = readonly [provider: string, version: string, query?: string];
export type Json = null | boolean | number | string | readonly Json[] | { readonly [name: string]: Json };

const admin = "platform admin";
const all = "/source-observations/provider-profiles";
export const table = "catalog_provider_integration_profile_versions";
const imports = "catalog_source_observation_integration_durable_jobs";
const reviews = "catalog_source_observation_bulk_review_jobs";

export const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
};
export const address = ([provider, version, query = ""]: Named, action: Action) =>
  `${all}/${encodeURIComponent(provider)}/${encodeURIComponent(version)}/${action}${query}`;
const confirmed = ([provider, version]: Named, action: Action, more: Row = {}) => ({
  lifecycleConfirmation: `confirm:provider-profile.${action}:${provider}:${version}`,
  ...more,
});
/** What tells one stored version from others of its name. */
export const exactly = (profileKey: string, unitKey: string) =>
  `?${new URLSearchParams({ profileKey, ingestionUnitKey: unitKey }).toString()}`;

export const asking = (bench: Bench) => {
  const { compare, at } = bench;
  const ask = (action: Action, named: Named, body: unknown): Ask =>
    at(address(named, action), admin, { method: "POST", body });
  const copied = (targetProfileVersion: unknown, more: Row = {}) => ({ targetProfileVersion, ...more });
  const does = (action: Action, status: number, named: Named, body?: unknown, door: Door = "front") =>
    compare.same(
      `${action} ${named.join("@")} ${JSON.stringify(body ?? "")}`,
      status,
      ask(action, named, body ?? (action === "clone" ? copied("parity-1") : confirmed(named, action))),
      { door },
    );
  /** What the TypeScript API cannot answer, the native host refuses. */
  const apart = async (action: Action, status: number, named: Named, body?: unknown) => {
    const name = `apart: ${action} ${named.join("@")} ${JSON.stringify(body ?? "")}`;
    const request = ask(action, named, body ?? confirmed(named, action));
    await compare.alone(name, "typescript", request, "front", 500);
    await compare.alone(name, "native", request, "front", status);
  };
  /**
   * Whatever the TypeScript API answers, the native host does too, or refuses where it fails. The host does not tell a
   * version with a member it cannot read, which `unread` is called for when the TypeScript API tells it. Where it
   * refuses such a version instead, `words` are what it says.
   */
  const alike = async (name: string, request: Ask, unread?: () => void, words?: string) => {
    const { typescript, native } = await compare.ask(request);
    if (words !== undefined && native.status === 400 && native.text.includes(words)) {
      if (typescript.status < 300) unread?.();
      return typescript.status;
    }
    if (unread && typescript.status < 300 && native.status === 500) {
      unread();
      return typescript.status;
    }
    const isRefused = typescript.status === 500 && native.status >= 400;
    compare.note(
      name,
      isRefused || typescript.status === native.status
        ? null
        : `answered ${typescript.status} and ${native.status}: ${native.text.slice(0, 200)}`,
    );
    pairSeen(bench, typescript, native);
    if (typescript.status === native.status && typescript.status < 500)
      compare.note(name, compare.twins.difference(readable(typescript.text), readable(native.text)));
    return typescript.status;
  };
  const list = async (name: string, door: Door = "front", relayed = door === "back") => {
    const answers = await compare.same(`every version ${name}`, 200, at(all, admin), { door, relayed });
    // One by one, so that a difference is told with the version it is in.
    type Items = Readonly<{ items: readonly Row[] }>;
    const [typescript, native] = [answers.typescript.json<Items>().items, answers.native.json<Items>().items];
    for (const [n, one] of typescript.entries())
      for (const [member, value] of Object.entries(one))
        compare.note(
          `${String(one["providerKey"])} ${String(one["profileKey"])}@${String(one["profileVersion"])} ${member} ${name}`,
          compare.twins.difference(JSON.stringify(value), JSON.stringify(native[n]?.[member]) ?? "left out"),
        );
  };
  return { does, apart, alike, list, copied, ask };
};

/** Every version the Catalog comes with, and what is done with one as a whole. */
export async function versions(bench: Bench) {
  const { compare, databases, at } = bench;
  const { does, apart, alike, list, copied } = asking(bench);
  await list("when there is none");
  for (const side of sides) await seedCatalogProviderIntegrationProfileVersions(databases.on(side, "catalog"));
  await list("the Catalog comes with");
  await list("at the other host", "back");
  const card: Named = ["tcgdex", "none"];
  await everyCaller(bench, "catalog.manage", [
    ["GET", all, 200, { needs: "catalog.view" }],
    ["POST", address(card, "clone"), 404],
    ["POST", address(card, "rollback"), 400],
    ["POST", address(card, "retire"), 400],
    ["POST", address(card, "deprecate"), 400],
  ]);

  // The reviews queued before hold everything up, whichever provider they are of.
  const stored = await databases
    .on("typescript", "catalog")
    .query<{ provider: string; profile: string; version: string; unit: string; active: boolean }>(
      `SELECT provider_key AS provider, profile_key AS profile, profile_version AS version, ingestion_unit_key AS unit,
        active FROM ${table} ORDER BY 1, 3, 2`,
    );
  const built = stored.rows.map((row) => ({
    ...row,
    named: [row.provider, row.version, exactly(row.profile, row.unit)] as Named,
  }));
  compare.note("versions the Catalog comes with", built.length > 5 ? null : `are only ${built.length}`);
  const [first] = built;
  for (const action of ["rollback", "retire", "deprecate"] as const) await does(action, 409, first!.named);
  for (const jobs of [reviews, imports])
    await onBoth(bench, `UPDATE ${jobs} SET status = 'completed', completed_at = now() WHERE completed_at IS NULL`);

  for (const { named } of built) await does("clone", 201, named, copied("parity-1"));
  for (const { named } of built) await does("clone", 201, named, copied("parity-2", { lifecycle: "test" }), "back");
  // So many need more memory than the host gives one answer, and are left to the TypeScript API.
  await list("and its copies", "front", true);
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'parity-2'`);
  // A copy is activated in place of the version it was made from, and the other way round.
  for (const { provider, profile, unit } of built)
    await alike(
      `rollback of the copy of ${provider} ${profile}`,
      at(address([provider, "parity-1", exactly(profile, unit)], "rollback"), admin, {
        method: "POST",
        body: confirmed([provider, "parity-1"], "rollback"),
      }),
    );
  for (const { named, active } of built)
    if (active) {
      await does("retire", 200, named);
      await does("rollback", 200, named);
      await does("rollback", 200, named, undefined, "back");
      await apart("retire", 400, named);
    }
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'parity-1'`);
  await list("when all are back");

  const [provider, version] = [first!.provider, first!.version];
  const plain = first!.named;
  const query = exactly(first!.profile, first!.unit);
  for (const action of ["rollback", "retire", "deprecate"] as const) {
    for (const body of [
      "{",
      "null",
      "[]",
      "7",
      {},
      { lifecycleConfirmation: null },
      { lifecycleConfirmation: [confirmed(plain, action).lifecycleConfirmation] },
      { lifecycleConfirmation: ` ${confirmed(plain, action).lifecycleConfirmation}` },
      confirmed(plain, action === "retire" ? "rollback" : "retire"),
      confirmed([provider, "parity-1"], action),
    ])
      await does(action, 400, plain, body);
    for (const none of [
      [provider, "none"],
      ["none", version],
      [provider, " "],
      [provider, version, "?profileKey=none"],
      [provider, version, "?ingestionUnitKey=none"],
    ] as const)
      await does(action, 404, none);
  }
  for (const body of ["{", "null", "[]"]) await does("clone", 400, plain, body);
  for (const none of [
    [provider, "none"],
    ["none", version],
    [provider, version, "?profileKey=none"],
  ] as const)
    await does("clone", 404, none);
  // Two profiles of one provider may give a version the same name.
  const names = built.map((row) => `${row.provider}@${row.version}`);
  const twice = built.find((row, n) => names.indexOf(`${row.provider}@${row.version}`) !== n);
  compare.note("a version of two profiles", twice ? null : "is none");
  for (const action of ["clone", "rollback", "retire", "deprecate"] as const)
    for (const one of [
      "",
      "?profileKey=%20&unitKey=",
      `?profileKey=%20${twice!.profile}%20`,
      `?unitKey=${twice!.unit}`,
    ])
      await alike(
        `${action} of a version of two profiles ${one}`,
        at(address([twice!.provider, twice!.version, one], action), admin, {
          method: "POST",
          body: { ...confirmed([twice!.provider, twice!.version], action), targetProfileVersion: "parity-3" },
        }),
      );

  for (const [target, more] of [
    [" parity 4 ", {}],
    [7, { lifecycle: "active" }],
    [words, { lifecycle: ["test"], authoringAudit: { createdByUserId: "usr_x" } }],
    [["a", null, 1.5], {}],
    [true, { lifecycle: "TEST" }],
  ] as const)
    await alike(
      `clone as ${JSON.stringify(target)}`,
      at(address(plain, "clone"), admin, { method: "POST", body: copied(target, more) }),
    );
  for (const target of [undefined, null, "", " "])
    await alike(
      `clone as ${JSON.stringify(target ?? null)}`,
      at(address(plain, "clone"), admin, { method: "POST", body: copied(target) }),
    );
  await apart("clone", 400, plain, copied("a\u0000"));
  await apart("clone", 400, plain, copied({ toString: 1 }));
  const mixed: Named = [` ${provider.toUpperCase()} `, ` ${version} `, query];
  await does("clone", 201, mixed, copied("parity-5"));
  await does("deprecate", 200, [provider, "parity-5", query]);
  // Only a draft or a version for tests is written over.
  await does("clone", 409, plain, copied("parity-5"));
  await does("clone", 409, plain, copied(version), "back");
  await does("clone", 201, plain, copied("parity-2"));
  await does("retire", 200, [provider, "parity-2", query]);
  await does("retire", 200, [provider, "parity-2", query]);
  await does("clone", 409, plain, copied("parity-2"));
  await does("deprecate", 200, [provider, "parity-2", query], undefined, "back");
  await does("rollback", 200, [provider, "parity-2", query]);
  await does("deprecate", 200, [provider, "parity-2", query]);
  await does("deprecate", 200, plain);
  await does("rollback", 200, plain);
  await list("after it all");
  await list("after it all, at the other host", "back");
}

/** A version that something was read with is kept, and jobs under way hold a change up. */
export async function used(bench: Bench) {
  const { databases } = bench;
  const { does, apart, list, copied } = asking(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const own_: Named = ["tcgdex", "v1", query];
  await does("clone", 201, [card.provider, card.version, query], copied("v1"));
  await list("that sayings were read with");
  await apart("retire", 400, own_);

  const job = (jobId: string, jobKind: string, payload: Row, more: Row = {}): Row => ({
    job_id: `job_profile_${jobId}`,
    job_kind: jobKind,
    status: "queued",
    payload,
    progress: { phase: "queued", completed: 0, total: 1 },
    event_context: own,
    created_at: "2026-01-02T03:04:05.678Z",
    updated_at: "2026-01-02T03:04:05.678Z",
    ...more,
  });
  const reading = (provider: unknown, more: Row = {}) => ({
    action: "import",
    scope: { provider, setId: "review" },
    ...more,
  });
  const held = async (name: string, rows: readonly Row[], status: number, into = imports) => {
    for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), into, row);
    for (const action of ["rollback", "retire", "deprecate"] as const) {
      if (action === "retire" && status === 200) continue;
      await does(action, status, own_, confirmed(own_, action, { held: name }), action === "retire" ? "back" : "front");
    }
    await onBoth(bench, `DELETE FROM ${into} WHERE job_id LIKE 'job_profile_%'`);
  };
  await held("nothing", [], 200);
  await held("an import", [job("a", "import", reading("tcgdex"))], 409);
  await held(
    "several",
    [
      job("c", "reapply", reading("TCGdex ", { action: "reapply" }), { status: "running" }),
      job("b", "extension-set-names", reading("scryfall", { profileSnapshot: { providerKey: "tcgdex" } })),
      job(
        "a",
        "extension-sealed-products",
        reading("tcgdex", { profileSnapshot: { providerKey: "tcgdex", profileVersion: "v2", profileKey: "a" } }),
        { created_at: "2026-01-03T03:04:05.678Z" },
      ),
      job("d", "import", reading("scryfall")),
    ],
    409,
  );
  await held("no provider", [job("a", "import", reading(undefined))], 409);
  await held(
    "others",
    [
      job("a", "import", reading("scryfall")),
      job("b", "import", reading("tcgdex"), { status: "completed", completed_at: "2026-01-03T03:04:05.678Z" }),
      job("c", "catalog-sync-scope", reading("tcgdex", { action: "catalog-sync-scope" })),
    ],
    200,
  );
  const ofOthers = others.map(([name, context]) => job(name, "import", reading("tcgdex"), { event_context: context }));
  await held("others' jobs", ofOthers, 409);
  const many = [..."abcdefghijkl"].map((name) => job(name, "import", reading("tcgdex")));
  await held("more jobs than are named", [...ofOthers, ...many], 409);
  const review = (action: string, scope: Row) => ({ action, scope, observationIds: [], selectionMode: "scope" });
  await held("reviews", [job("a", "promote", review("promote", { provider: "tcgdex" }))], 409, reviews);
  await held("a review of any", [job("a", "promote", review("promote", {}))], 409, reviews);
  await held(
    "other reviews",
    [
      job("a", "reject", review("reject", { provider: "tcgdex" })),
      job("b", "promote", review("promote", { provider: "scryfall" })),
      job("c", "defer", review("defer", {})),
    ],
    200,
    reviews,
  );
  await does("rollback", 200, [card.provider, card.version, query]);
}

/** The fields an operator gives of each part, one time or two, and what an empty form of it answers. */
const parts: Readonly<Record<string, readonly [empty: number, ...forms: Readonly<Record<string, string>>[]]>> = {
  basics: [
    200,
    { displayName: ` ${words} `, lifecycle: "test", status: "planned", capabilities: " a, ,b,", languageOptions: "en" },
    { displayName: " ", lifecycle: "active", status: " active", capabilities: " , ", supportedScopes: "set" },
  ],
  "provider-options": [
    200,
    {
      optionQueryIndex: "0",
      optionQueryDisplayName: " Sets ",
      optionQueryScope: "set",
      optionQueryOperation: "list-sets",
    },
    { optionQueryIndex: " 1st ", optionQueryDisplayName: "Cards" },
    { optionQueryIndex: "-4", optionQueryScope: " " },
    { optionQueryIndex: "1000", optionQueryScope: "none" },
  ],
  connector: [
    200,
    {
      connectorKind: "graph",
      connectorBaseUrl: " https://api.example ",
      connectorTransportOwns: "a,b",
      connectorMappingOwns: "c",
    },
    { connectorTransportOwns: ",", connectorMappingOwns: words },
  ],
  "catalog-field-mapping": [200, { blueprintKey: "card", categoryKey: " " }, { categoryKey: "cards" }],
  "source-contract": [
    200,
    {
      sourceOwner: "Somebody",
      sourceRepository: " ",
      sourceCommit: "abc",
      sourceDocumentPath: "docs/a.md",
      fixtureSetVersion: "7",
    },
    { sourceOwner: " ", sourceCommit: "" },
  ],
  fixtures: [
    200,
    { fixtureRoot: "somewhere", coveredFlows: "import,none", liveProviderCallsAllowed: " false " },
    { coveredFlows: "" },
  ],
  "source-observation": [
    200,
    { observationIdPath: "card.id", externalKeyPath: "id", sourceUrlPath: " ", sourceUpdatedAtPath: "updated" },
    { observationIdPath: "card.id" },
  ],
  "normalized-observation": [
    200,
    { normalizedOutputKind: "sealed", normalizedLanguagePath: "language" },
    { normalizedLanguagePath: " language " },
  ],
  "external-references": [
    200,
    {
      externalReferenceProviderKey: "other",
      externalReferenceTarget: "product-reference",
      externalKeyPrefix: "other:",
    },
    { externalKeyPrefix: "" },
  ],
  "selected-options": [200, { selectedOptionDimensionKey: "finish" }, { selectedOptionDimensionKey: " " }],
  "reference-hierarchy": [
    200,
    { referenceHierarchyType: "set", referenceHierarchyProviderAttribute: "setId" },
    { referenceHierarchyType: "" },
  ],
  "duplicate-prevention": [
    200,
    { exactExternalCatalogItemReferencesFirst: "on", ambiguousCandidatePolicy: "block-promotion", replayPolicy: "x" },
    { exactExternalCatalogItemReferencesFirst: "yes" },
    { exactExternalCatalogItemReferencesFirst: "true", replayPolicy: " " },
  ],
  "promotion-plan": [200, { promotionPlanKind: "other", promotionRequiresReview: "true" }, { promotionPlanKind: "" }],
  "retirement-plan": [
    200,
    { retirementTrackingIssue: " 7.50 ", retirementReason: words },
    { retirementTrackingIssue: "none", retirementReason: "Later" },
    { retirementTrackingIssue: "0x10" },
    { retirementTrackingIssue: "Infinity", retirementReason: " " },
  ],
  "migration-evidence": [
    400,
    { migrationEvidenceText: ` ${words} `, migrationFixtureRunId: " run_1 " },
    { migrationEvidenceText: "Seen again", migrationFixtureRunId: "" },
  ],
};
/** Where a version keeps what a part writes. */
const kept: Readonly<Record<string, readonly [profile: readonly string[], contract: readonly string[]]>> = {
  basics: [["displayName", "status", "capabilities", "supportedScopes", "languageOptions"], ["displayName"]],
  "provider-options": [["optionQueries"], []],
  connector: [["connector"], ["connector"]],
  "catalog-field-mapping": [["catalogFieldMapping"], []],
  "source-observation": [[], ["sourceObservation"]],
  "normalized-observation": [["normalizedObservationMapping"], ["normalizedObservation"]],
  "external-references": [["externalReferenceExtractionRules"], ["externalReferences"]],
  "selected-options": [["selectedOptionMapping"], []],
  "reference-hierarchy": [["referenceHierarchyMapping"], ["referenceHierarchy"]],
  "duplicate-prevention": [["duplicatePreventionMapping", "ambiguityRules"], ["duplicatePrevention"]],
  "promotion-plan": [[], ["promotionCommandPlan"]],
  "migration-evidence": [[], ["sourceObservation"]],
};
type Revisions = Readonly<Record<string, string>>;
type Told = Readonly<{ sectionFingerprints: Revisions }>;
/** What each side calls the state a part is in. */
type Each = Readonly<Record<Side, string | undefined>>;

/** The fingerprint of the part that keeps when it was written, which each side has a time of its own for. */
const seen = (answer: Answer) =>
  answer.status < 300
    ? (answer.json<Partial<Told>>().sectionFingerprints?.["migration-evidence"]?.replace("sha256:", "") ?? null)
    : null;
/** Says so of two answers, before they are compared. */
function pairSeen({ compare }: Bench, typescript: Answer, native: Answer) {
  const hashes = [seen(typescript), seen(native)] as const;
  if (hashes[0] && hashes[1]) compare.twins.pair(...(hashes as readonly [string, string]));
}

const editing = (bench: Bench) => {
  const place = (named: Named, part: string) => address(named, "clone").replace("/clone", `/sections/${part}`);
  const form = (named: Named, part: string, fields: unknown, revision?: string): Ask =>
    bench.at(place(named, part), admin, {
      method: "PATCH",
      ...(revision === undefined ? {} : { headers: { "If-Match": revision } }),
      body: { fields },
    });
  return { place, form };
};

/** Every part of a version, as its form posts it, over what is stored. */
export async function edited(bench: Bench) {
  const { compare, at, databases } = bench;
  const { does, list, copied } = asking(bench);
  const { place, form } = editing(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const from: Named = [card.provider, card.version, query];
  const named: Named = [card.provider, "edit", query];
  const copy = async (version: string) => {
    const { typescript, native } = await does("clone", 201, from, copied(version));
    return {
      typescript: typescript.json<Told>().sectionFingerprints,
      native: native.json<Told>().sectionFingerprints,
    };
  };
  const save = (part: string, fields: unknown, status: number, revision?: string | Each, door: Door = "front") => {
    const of = (side: Side) => (typeof revision === "object" ? revision[side] : revision);
    const name = `${part} ${JSON.stringify(fields)} at ${of("native") ?? "none"}`;
    return compare.same(name, status, (side) => form(named, part, fields, of(side)), { door, hashOf: seen });
  };
  const revisionOf = (
    told: Readonly<Record<Side, Revisions>>,
    part: string,
    written = (text: string) => text,
  ): Each => ({
    typescript: written(told.typescript[part]!),
    native: written(told.native[part]!),
  });

  // A part that was read before the others changed is still the one that was read.
  let revisions = await copy("edit");
  const first = revisions;
  for (const [part, [empty, ...forms]] of Object.entries(parts)) {
    let last = first;
    for (const [n, fields] of [{}, ...forms, forms[0]!].entries()) {
      const status = n === 0 ? empty : 200;
      const door = n === 2 ? "back" : "front";
      const revision = revisionOf(last, part, (text) => (n % 2 ? `"${text}"` : ` W/"${text}" `));
      const { typescript, native } = await save(part, fields, status, revision, door);
      if (typescript.status !== 200 || native.status !== 200) continue;
      last = revisions = {
        typescript: typescript.json<Told>().sectionFingerprints,
        native: native.json<Told>().sectionFingerprints,
      };
    }
    const isAsBefore = first.native[part] === last.native[part];
    await save(part, forms[0], isAsBefore ? 200 : 409, revisionOf(first, part));
  }
  await list("after every part changed");

  // A request without a body is refused before anything is asked of its header.
  const good = revisions.native["fixtures"];
  await everyCaller(bench, "catalog.manage", [
    ["PATCH", place(named, "fixtures"), 400],
    ["PATCH", place(named, "none"), 400],
  ]);
  for (const revision of [undefined, "", "*", '"*"', "W/", '""']) await save("fixtures", {}, 428, revision);
  for (const revision of ["other", `${good}0`, `"${good}`, `"${good}", "other"`])
    await save("fixtures", {}, 409, revision);
  await save("fixtures", {}, 409, revisionOf(revisions, "basics"));
  await save("none", {}, 400, good);
  await save("FIXTURES", {}, 400, good);
  for (const fields of [
    undefined,
    null,
    [],
    "fixtureRoot",
    { fixtureRoot: null },
    { fixtureRoot: 7, other: "x" },
    { other: "x", fixtureRoot: 7 },
    { other: 7, 3: "x" },
    { liveProviderCallsAllowed: "true" },
    { liveProviderCallsAllowed: false },
    { displayName: "x" },
  ])
    await save("fixtures", fields, 400, good);
  await save("promotion-plan", { promotionRequiresReview: "on" }, 400, revisionOf(revisions, "promotion-plan"));
  await save("migration-evidence", { migrationEvidenceText: " " }, 400, revisionOf(revisions, "migration-evidence"));
  for (const body of ["{", "null", "[]", "7", ""]) {
    const request = at(place(named, "fixtures"), admin, { method: "PATCH", headers: { "If-Match": good! }, body });
    await compare.same(`a form that is ${JSON.stringify(body)}`, 400, request);
  }
  // What only the native host refuses, because PostgreSQL keeps no such text.
  const nul = form(named, "fixtures", { fixtureRoot: "a\u0000" }, good);
  await compare.alone("a text with a NUL", "native", nul, "front", 400);

  // Only a draft or a version for tests, and only one that is there.
  const elsewhere = async (one: Named, status: number, part = "fixtures") => {
    const request = form(one, part, part === "fixtures" ? {} : { migrationEvidenceText: "x" }, "x");
    await compare.same(`a part of ${one.join("@")}`, status, request);
  };
  await elsewhere(from, 409);
  await elsewhere(from, 409, "migration-evidence");
  await elsewhere([card.provider, "none", query], 404);
  await elsewhere(["none", "edit"], 404);
  await elsewhere([card.provider, "edit", "?profileKey=none"], 404);
  await elsewhere([` ${card.provider.toUpperCase()} `, " edit ", query], 409);
  const twice = await databases.on("typescript", "catalog").query<{
    provider: string;
    version: string;
  }>(`SELECT provider_key AS provider, profile_version AS version FROM ${table} GROUP BY 1, 2 HAVING count(*) > 1`);
  await elsewhere([twice.rows[0]!.provider, twice.rows[0]!.version], 409);
  const job = {
    job_id: "job_profile_part",
    job_kind: "import",
    status: "queued",
    payload: { action: "import", scope: { provider: card.provider } },
    progress: { phase: "queued", completed: 0, total: 1 },
    event_context: own,
    created_at: "2026-01-02T03:04:05.678Z",
    updated_at: "2026-01-02T03:04:05.678Z",
  };
  for (const side of sides) await insert(databases.on(side, "catalog"), imports, job);
  await save("fixtures", {}, 409, good);
  await save("fixtures", { other: "x" }, 400, good);
  await onBoth(bench, `DELETE FROM ${imports} WHERE job_id = 'job_profile_part'`);

  // Without a contract some parts have nothing to be written to.
  await onBoth(bench, `UPDATE ${table} SET executable_mapping_contract_json = NULL WHERE profile_version = 'edit'`);
  await does("clone", 201, named, copied("edit-2"));
  const now = await compare.ask(at(all, admin));
  const stored = (answer: Answer) =>
    answer
      .json<{ items: readonly (Told & Readonly<{ providerKey: string; profileVersion: string }>)[] }>()
      .items.find((one) => one.providerKey === card.provider && one.profileVersion === "edit")!.sectionFingerprints;
  revisions = { typescript: stored(now.typescript), native: stored(now.native) };
  const needs = new Set(["source-observation", "normalized-observation", "external-references"]);
  for (const part of ["reference-hierarchy", "duplicate-prevention", "promotion-plan"]) needs.add(part);
  for (const [part, [, fields]] of Object.entries(parts))
    await save(part, fields, needs.has(part) ? 400 : 200, revisionOf(revisions, part));
  await list("after a version without a contract changed");
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version LIKE 'edit%'`);
}

/** Parts changed at once are all kept, and of one part only one change is. */
export async function editedAtOnce(bench: Bench) {
  const { compare, databases } = bench;
  const { does, copied } = asking(bench);
  const { form } = editing(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const named: Named = [card.provider, "edit-race", query];
  const { native } = await does("clone", 201, [card.provider, card.version, query], copied("edit-race"));
  const revisions = native.json<Told>().sectionFingerprints;
  await atOnce(
    bench,
    "parts changed at once",
    [200],
    [
      form(named, "basics", { displayName: "Race" }, revisions["basics"]),
      form(named, "fixtures", { fixtureRoot: "race" }, revisions["fixtures"]),
      form(named, "retirement-plan", { retirementReason: "Race" }, revisions["retirement-plan"]),
    ],
  );
  const { rows } = await databases.on("native", "catalog").query<{ kept: boolean }>(
    `SELECT profile_json->>'displayName' = 'Race' AND fixture_contract_json->>'fixtureRoot' = 'race'
        AND retirement_plan_json->>'diagnosticText' = 'Race' AS kept
      FROM ${table} WHERE profile_version = 'edit-race'`,
  );
  compare.note("parts changed at once", rows.length === 1 && rows[0]!.kept ? null : "are not all kept");
  const answers = await atOnce(
    bench,
    "one part changed at once",
    [200, 409],
    ["a", "b", "c", "d"].map((text) =>
      form(named, "promotion-plan", { promotionPlanKind: text }, revisions["promotion-plan"]),
    ),
  );
  const count = answers.filter(({ status }) => status === 200).length;
  compare.note("one part changed at once", count === 1 ? null : `is kept ${count} times`);
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'edit-race'`);
}

/** Parts of versions in which what a part writes is missing or of another kind. */
export async function editedOdd(bench: Bench) {
  const { compare, at } = bench;
  const { alike, copied } = asking(bench);
  const { form } = editing(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const [odd_, copy]: readonly Named[] = [
    [card.provider, "odd-part", query],
    [card.provider, "odd-part-copy", query],
  ];
  const outcomes = new Map<number, number>();
  const unread: string[] = [];
  await onBoth(
    bench,
    `INSERT INTO ${table} (provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, profile_json,
        source_contract_json, fixture_contract_json, retirement_plan_json, executable_mapping_contract_json)
      SELECT provider_key, profile_key, 'odd-part', ingestion_unit_key, 'draft', profile_json, source_contract_json,
        fixture_contract_json, retirement_plan_json, executable_mapping_contract_json
      FROM ${table} WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3`,
    [card.provider, card.profile, card.version],
  );
  type Whole = Readonly<Record<string, Json>>;
  const instead: readonly (Json | undefined)[] = [
    undefined,
    null,
    "",
    "x",
    7,
    [],
    [7, null, "x", {}],
    {},
    { kind: "x", selector: 7 },
  ];
  for (const [part, members] of Object.entries(kept))
    for (const [column, whole, names] of [
      ["profile_json", card.profile_json as Whole, members[0]],
      ["executable_mapping_contract_json", card.contract as Whole, members[1]],
    ] as const) {
      const write = (value: Json) =>
        onBoth(bench, `UPDATE ${table} SET ${column} = $1::jsonb WHERE profile_version = 'odd-part'`, [
          JSON.stringify(value),
        ]);
      for (const name of names)
        for (const other of instead) {
          const { [name]: _, ...rest } = whole;
          await write(other === undefined ? rest : { ...rest, [name]: other });
          const place = `${part} with ${name} ${JSON.stringify(other ?? null)}`;
          const cloned = await compare.ask(
            at(address(odd_!, "clone"), admin, { method: "POST", body: copied("odd-part-copy") }),
          );
          const told = cloned.typescript.status === 201 && cloned.native.status === 201;
          const revision = told ? cloned.native.json<Told>().sectionFingerprints[part]! : "x";
          for (const fields of [{}, parts[part]![1]!]) {
            const status = await alike(
              `${place} ${JSON.stringify(fields)}`,
              form(told ? copy! : odd_!, part, fields, revision),
              () => unread.push(place),
            );
            outcomes.set(status, (outcomes.get(status) ?? 0) + 1);
          }
          await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'odd-part-copy'`);
        }
      await write(whole);
    }
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'odd-part'`);
  compare.note("odd parts", (outcomes.get(200) ?? 0) > 50 ? null : `are few: ${JSON.stringify([...outcomes])}`);
  compare.note("odd parts only the TypeScript API tells", unread.length === 0 ? null : unread.join(", "));
}

/** The active version of a provider that has a contract. */
export async function cards({ databases }: Bench, provider: string) {
  const { rows } = await databases
    .on("typescript", "catalog")
    .query<{ provider: string; profile: string; version: string; unit: string; profile_json: Json; contract: Json }>(
      `SELECT provider_key AS provider, profile_key AS profile, profile_version AS version, ingestion_unit_key AS unit,
        profile_json, executable_mapping_contract_json AS contract
      FROM ${table} WHERE provider_key = $1 AND active AND executable_mapping_contract_json IS NOT NULL
      ORDER BY profile_key LIMIT 1`,
      [provider],
    );
  if (!rows[0]) throw new Error(`${provider} has no active version`);
  return rows[0];
}

/** The same value once for every place in it, with something else or nothing there. */
export function* altered(
  value: Json,
  more: readonly (Json | undefined)[],
): Generator<readonly [place: string, value: Json]> {
  if (value === null || typeof value !== "object") return;
  const names = Array.isArray(value) ? [...value.keys()].slice(0, 2) : Object.keys(value);
  for (const name of names) {
    const with_ = (other: Json | undefined): Json => {
      if (Array.isArray(value))
        return other === undefined
          ? value.filter((_, n) => n !== name)
          : value.map((one, n) => (n === name ? other : one));
      const rest = Object.fromEntries(Object.entries(value).filter(([one]) => one !== name));
      return other === undefined ? rest : { ...rest, [name]: other };
    };
    const now = (value as Record<string | number, Json>)[name]!;
    for (const other of more) yield [`${name} ${JSON.stringify(other ?? "left out")}`, with_(other)];
    for (const [place, inside] of altered(now, more)) yield [`${name}.${place}`, with_(inside)];
  }
}

/**
 * Versions of a provider in which something is missing or of another kind: both say the same of each, but for so
 * many that only the TypeScript API tells. Those have a text or a number for a list or for fields, or a dimension
 * without its key.
 */
export const odd =
  (provider: string, kinds: readonly (Json | undefined)[], untold: number) =>
  async (bench: Bench): Promise<void> => {
    const { compare, at } = bench;
    const { does, alike, copied } = asking(bench);
    const outcomes = new Map<number, number>();
    const unread: string[] = [];
    const card = await cards(bench, provider);
    const named: Named = [provider, "odd", exactly(card.profile, card.unit)];
    await onBoth(
      bench,
      `INSERT INTO ${table} (provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, profile_json,
          source_contract_json, fixture_contract_json, retirement_plan_json, executable_mapping_contract_json)
        SELECT provider_key, profile_key, 'odd', ingestion_unit_key, 'test', profile_json, source_contract_json,
          fixture_contract_json, retirement_plan_json, executable_mapping_contract_json
        FROM ${table} WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3`,
      [card.provider, card.profile, card.version],
    );
    const at_ = [card.provider, card.profile];
    for (const [column, whole] of [
      ["profile_json", card.profile_json],
      ["executable_mapping_contract_json", card.contract],
    ] as const) {
      const write = (value: Json) =>
        onBoth(
          bench,
          `UPDATE ${table} SET ${column} = $3::jsonb
            WHERE provider_key = $1 AND profile_key = $2 AND profile_version = 'odd'`,
          [...at_, JSON.stringify(value)],
        );
      for (const [place, value] of altered(whole, kinds)) {
        await write(value);
        const status = await alike(
          `${provider} ${column} ${place}`,
          at(address(named, "clone"), admin, { method: "POST", body: copied("odd-copy") }),
          () => unread.push(place),
        );
        outcomes.set(status, (outcomes.get(status) ?? 0) + 1);
      }
      await write(whole);
    }
    // One that lacks something is kept, with what it lacks.
    await onBoth(
      bench,
      `UPDATE ${table} SET executable_mapping_contract_json = NULL
        WHERE provider_key = $1 AND profile_key = $2 AND profile_version = 'odd'`,
      at_,
    );
    await does("clone", 201, named, copied("kept"));
    const graded = card.unit.replace(/^([^:]+:[^:]+):[^:]+/u, "$1:graded-card");
    await onBoth(
      bench,
      `UPDATE ${table} SET ingestion_unit_key = $3
        WHERE provider_key = $1 AND profile_key = $2 AND profile_version = 'odd'`,
      [...at_, graded],
    );
    await does("clone", 201, [provider, "odd", exactly(card.profile, graded)], copied("kept-graded"));
    await onBoth(
      bench,
      `DELETE FROM ${table} WHERE provider_key = $1 AND profile_key = $2 AND profile_version LIKE 'odd%'`,
      at_,
    );
    compare.note("odd versions", (outcomes.get(201) ?? 0) > 50 ? null : `are few: ${JSON.stringify([...outcomes])}`);
    compare.note(
      "versions only the TypeScript API tells",
      unread.length === untold ? null : `are ${unread.length}: ${unread.join(", ")}`,
    );
  };

/** A list with a unit nobody can read is not told. */
export async function unread(bench: Bench) {
  await onBoth(
    bench,
    `INSERT INTO ${table} (provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, profile_json,
        source_contract_json, fixture_contract_json)
      VALUES ('odd', 'odd', 'odd', 'nothing', 'draft', '{}', '{}', '{}')`,
  );
  await bench.compare.alone("a unit nobody can read", "native", bench.at(all, admin), "front", 500);
  await onBoth(bench, `DELETE FROM ${table} WHERE provider_key = 'odd'`);
}
/** Changes at once leave one version active, and the tables say the same of every version. */
export async function atTheSameTime(bench: Bench) {
  const { compare, databases } = bench;
  const { does, list, copied, ask } = asking(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const several = ["race-1", "race-2", "race-3", "race-4"].map((version) => ["tcgdex", version, query] as Named);
  for (const [, version] of several) await does("clone", 201, [card.provider, card.version, query], copied(version));
  await atOnce(
    bench,
    "activated at once",
    [200],
    several.map((named) => ask("rollback", named, confirmed(named, "rollback"))),
  );
  const inUse = `SELECT profile_version AS version FROM ${table}
    WHERE provider_key = $1 AND ingestion_unit_key = $2 AND active`;
  const { rows } = await databases.on("native", "catalog").query(inUse, [card.provider, card.unit]);
  compare.note("active after changes at once", rows.length === 1 ? null : JSON.stringify(rows));
  for (const named of several) await does("rollback", 200, named);
  await does("rollback", 200, [card.provider, card.version, query]);
  for (const named of several) await does("retire", 200, named);
  await list("after changes at once");
  for (const [name, from, order] of [
    ["versions", table, "provider_key, profile_key, profile_version"],
    [
      "sections of versions",
      "catalog_provider_profile_version_sections",
      "provider_key, profile_key, profile_version, section_key",
    ],
    [
      "faults of versions",
      "catalog_provider_profile_version_section_diagnostics",
      "provider_key, profile_key, profile_version, section_key, diagnostic_index",
    ],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${from} row ORDER BY ${order}`;
    const count = await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
    compare.note(name, count > 0 ? null : "are none");
  }
}
