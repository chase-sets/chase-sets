import { sameKept } from "./agent-call-logs";
import { expected, nobody, same, told, unavailable, wrong } from "./agent-calls";
import {
  changes as changesOf,
  content,
  doors,
  found,
  granted,
  inProgress,
  internal,
  operator,
  unknown,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { batches, imports, sets, stored as batched, units } from "./catalog-batches";
import { tables } from "./catalog-changes";
import { contentType, hashed, inclusionPolicy, item, words } from "./catalog-fixtures";
import { addTo, jobs as importJobs } from "./catalog-imports";
import { everywhere, gone, made, refused, shirt, wrong as misread } from "./catalog-measures";
import { jobs as reviews } from "./catalog-observations";
import { scope } from "./catalog-queues";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { events } from "./identity-attempts";

/** What an operator agrees to, in the words of each. What only asks has none. */
const sentences = {
  "catalog.preview-product-measure-profile": "",
  "catalog.create-product-measure-profile": "Create Product Measure Profile.",
  "catalog.revise-product-measure-profile": "Revise Product Measure Profile.",
  "catalog.archive-product-measure-profile": "Archive Product Measure Profile.",
  "catalog.replace-product-contents": "Replace Product Contents.",
  "catalog.pause-provider-refresh": "Pause Provider Refresh.",
  "catalog.resume-provider-refresh": "Resume Provider Refresh.",
  "catalog.propose-scope-mapping": "Propose Scope Mapping.",
  "catalog.review-scope-mappings": "Review Scope Mappings.",
  "catalog.cancel-scope-sync-batch": "Cancel Scope Sync Batch.",
  "catalog.resume-scope-sync-batch": "Resume Scope Sync Batch.",
  "catalog.retry-scope-sync-unit": "Retry Scope Sync Unit.",
  "catalog.cancel-merge-candidate-bulk-job": "Cancel Merge Candidate Bulk Job.",
} as const;
type Change = keyof typeof sentences;
const preview = "catalog.preview-product-measure-profile";
const replace = "catalog.replace-product-contents";
const [propose, review] = ["catalog.propose-scope-mapping", "catalog.review-scope-mappings"] as const;
const [pause, resume] = ["catalog.pause-provider-refresh", "catalog.resume-provider-refresh"] as const;
const cancelJob = "catalog.cancel-merge-candidate-bulk-job";

const mapped = {
  scopeRecordId: scope.set,
  providerKey: "tcgdex",
  unitKey: "agents",
  coordinates: { setId: "base1", setName: "Base" },
};
/** Each with arguments that fit, about what is not there. */
const ofNothing: Readonly<Record<Change, Row>> = {
  [preview]: { ...shirt, action: "create" },
  "catalog.create-product-measure-profile": shirt,
  "catalog.revise-product-measure-profile": { profileId: "pmp_none", name: "None" },
  "catalog.archive-product-measure-profile": { profileId: "pmp_none" },
  [replace]: { containerCatalogItemId: item.missing, expectedVersion: 0, lines: [] },
  [pause]: { providerKey: "nothing" },
  [resume]: { providerKey: "nothing" },
  [propose]: { ...mapped, coordinates: {} },
  [review]: { intent: "accept", mappingIds: ["missing"] },
  "catalog.cancel-scope-sync-batch": { batchId: "nothing" },
  "catalog.resume-scope-sync-batch": { batchId: "nothing" },
  "catalog.retry-scope-sync-unit": { batchId: "nothing", scopeRecordId: "nothing" },
  [cancelJob]: { jobId: "nothing" },
};
const changes = Object.keys(ofNothing) as readonly Change[];

const { asks: asked, alike } = changesOf("catalog", sentences, told);
/** What only asks takes neither a key nor a confirmation. */
const without = { idempotencyKey: undefined, confirmed: undefined, confirmationText: undefined };
const asks = (tool: Change, given: Row, headers: Readonly<Record<string, string>>) =>
  asked(tool, tool === preview ? { ...given, ...without } : given, headers);

/** The two sides resolve a fact at two times, so its hash is worked out from what each answered. */
function hashOf(answer: Answer) {
  const fact = content(answer);
  if (!fact?.resolvedFactHash) return null;
  const { resolvedFactHash: _hash, version: _version, ...rest } = fact;
  return hashed(rest);
}

let asking = 0;
/**
 * Asks for something, and again at the other host. `says` is null where it is done, the words it is refused in, or
 * "refused" for whatever words both have; undefined only compares. The second answer is the first, and nothing more is stored.
 */
async function carry(bench: Bench, tool: Change, given: Row, says: string | null | undefined, added = 0) {
  const its = `${tool} given ${JSON.stringify(given).slice(0, 200)}`;
  const door = doors[(asking += 1) % 2]!;
  const ask = asks(tool, given, operator(bench));
  const before = await events(bench, "native", "catalog");
  const answers = await same(bench.compare, its, 200, ask, { door, hashOf });
  if (says === "refused") bench.compare.note(its, wrong(answers) === null ? "is not refused" : null);
  else if (says !== undefined) expected(bench, its, answers, says);
  if (wrong(answers)?.startsWith(internal)) bench.compare.note(its, "failed");
  found(bench, `${its}: its events`, (await events(bench, "native", "catalog")) - before, added);
  if (tool === preview) return answers;
  const again = await same(bench.compare, `${its}, again`, 200, ask, {
    door: door === "front" ? "back" : "front",
    hashOf,
  });
  found(bench, `${its}, again: its words`, wrong(again), wrong(answers));
  found(bench, `${its}, again: its events`, (await events(bench, "native", "catalog")) - before, added);
  return answers;
}

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await events(bench, "native", "catalog");
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, asks(tool, ofNothing[tool], headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  found(bench, "the events of who may not", await events(bench, "native", "catalog"), before);
  await sameKept(bench, "what was kept of every caller", 100);
  await granted(bench, 1, "platform-admin", accounts.owner);
}

/** What is refused before anything is looked for. */
export async function misfits(bench: Bench) {
  for (const tool of changes) {
    const given = ofNothing[tool];
    await carry(bench, tool, {}, "refused");
    await carry(bench, tool, { ...given, more: 1 }, "refused");
    await carry(bench, tool, { ...given, confirmed: false }, "refused");
    for (const [name, value] of Object.entries(given)) {
      await carry(bench, tool, { ...given, [name]: { a: 1 } }, "refused");
      if (typeof value !== "string") continue;
      for (const odd of ["", " \u00a0"]) await carry(bench, tool, { ...given, [name]: odd }, "refused");
    }
  }
  await sameKept(bench, "what was kept of misfits", 200);
  await sameKeys(bench, "the keys of misfits", 30);
}

/** Sizes that an operator's agent looks at first, gives, corrects and takes away. */
export async function profiles(bench: Bench) {
  await everywhere(bench, made);
  const [create, revise, archive] = [
    "catalog.create-product-measure-profile",
    "catalog.revise-product-measure-profile",
    "catalog.archive-product-measure-profile",
  ] as const;
  const about = { profileId: shirt.profileId };
  for (const odd of misread)
    if (typeof odd === "object" && odd !== null && !Array.isArray(odd))
      await carry(bench, create, odd as Row, "refused");
  for (const change of refused) {
    await carry(bench, preview, { ...shirt, ...change, action: "create" }, undefined);
    await carry(bench, create, { ...shirt, ...change }, "refused");
  }
  await carry(bench, preview, { ...shirt, action: "create" }, null);
  await carry(bench, create, shirt, null, 1);
  await carry(bench, create, shirt, null);
  await carry(bench, create, { ...shirt, name: "Another" }, "refused");
  const heavier = { ...about, unitWeightOunces: 7.25 };
  const known = { ...heavier, confidence: shirt.confidence };
  const unsaid = "Say how the new size and weight are known: give the confidence with them.";
  await carry(bench, preview, { ...heavier, action: "revise" }, unsaid);
  await carry(bench, revise, heavier, unsaid);
  await carry(bench, preview, { ...known, action: "revise" }, null);
  await carry(bench, revise, { ...known, physicalFlags: [] }, null, 1);
  await carry(bench, revise, heavier, null);
  await carry(bench, revise, { ...about, name: " \u00a0" }, "refused");
  await carry(bench, revise, { ...about, profileId: "pmp_none", name: "None" }, "refused");
  await carry(bench, revise, about, null);
  await carry(bench, archive, { profileId: "pmp_none" }, "refused");
  const accepted = { ...about, acceptedProfileIds: shirt.acceptedProfileIds };
  await carry(bench, preview, { ...accepted, action: "archive" }, null);
  await carry(bench, archive, accepted, null, 1);
  await carry(bench, archive, accepted, null);
  await carry(bench, revise, { ...about, name: "Later" }, "refused");
  await everywhere(bench, gone);
  await sameKept(bench, "what was kept of sizes", 60);
  await sameKeys(bench, "the keys of sizes", 30);
}

/** What a sealed product holds, each time at the version it has reached. */
export async function contents(bench: Bench) {
  const pack = { contentTypeId: contentType.pack, containedCatalogItemId: item.pack, quantity: 36 };
  const card = {
    contentTypeId: contentType.card,
    quantity: null,
    inclusionPolicyId: ` ${inclusionPolicy.sure} `,
    provenance: { source: "agents", page: 1.5 },
  };
  const box = (expectedVersion: number, lines: readonly Row[], more: Row = {}) => ({
    containerCatalogItemId: item.box,
    expectedVersion,
    lines,
    ...more,
  });
  const other = "containerCatalogItemId must start with cat_.";
  await carry(bench, replace, box(0, [], { containerCatalogItemId: contentType.pack }), other);
  await carry(bench, replace, box(-1, [], { containerCatalogItemId: contentType.pack }), other);
  for (const expectedVersion of [-1, 1.5, 1e300, -1e300, "0", null]) {
    await carry(bench, replace, { ...box(0, [pack]), expectedVersion }, "refused");
    await carry(bench, replace, { ...box(0, [pack]), expectedVersion, confirmed: false }, "refused");
  }
  for (const line of [
    {},
    { ...pack, more: 1 },
    { ...pack, quantity: -1 },
    { ...pack, quantity: 1.5 },
    { ...pack, contentTypeId: contentType.retired },
    { ...pack, contentTypeId: "pct_none" },
    { ...pack, containedCatalogItemId: item.missing },
    { ...pack, containedCatalogItemId: item.box },
    { ...card, inclusionPolicyId: inclusionPolicy.retired },
    { ...pack, containedSelectedOptions: [{ dimensionId: "a" }] },
  ])
    await carry(bench, replace, box(0, [line]), "refused");
  await carry(bench, replace, box(0, [pack], { containerCatalogItemId: item.missing }), "refused");
  await carry(bench, replace, box(7, [pack]), "refused");
  const first = await carry(bench, replace, box(0, [pack, card]), null, 2);
  const version = Number(content(first.native)?.version);
  await carry(bench, replace, box(version, [card, pack]), null);
  await carry(bench, replace, box(0, [pack]), "refused");
  await carry(bench, replace, box(version, [pack]), null, 2);
  await sameKept(bench, "what was kept of contents", 40);
  await sameKeys(bench, "the keys of contents", 15);
}

/** When providers are read, and which of their sets is which of the Catalog's. */
export async function providers(bench: Bench) {
  await everywhere(bench, ["DELETE FROM catalog_provider_refresh_schedule"]);
  const nowhere = "provider_refresh_schedule_not_found";
  for (const [tool, given, says] of [
    [pause, { providerKey: "tcgdex", reason: "  Too many\n" }, null],
    [pause, { providerKey: " TCGdex " }, null],
    [pause, { providerKey: "scryfall", reason: "long ".repeat(500) }, null],
    [pause, { providerKey: "mtgjson", reason: " " }, null],
    [pause, { providerKey: "tcg/dex" }, nowhere],
    [resume, { providerKey: "tcgdex" }, null],
    [resume, { providerKey: " MTGJSON" }, null],
    [resume, { providerKey: "another" }, nowhere],
    [pause, { providerKey: " " }, "providerKey is required."],
    [resume, { providerKey: "" }, "providerKey is required."],
  ] as const)
    await carry(bench, tool, given, says);

  const proposed = async (given: Row, added: number) => {
    const answers = await carry(bench, propose, { ...mapped, ...given }, null, added);
    return String(content(answers.native)?.mappingId);
  };
  for (const given of [
    { scopeRecordId: " " },
    { providerKey: "" },
    { unitKey: " " },
    { coordinates: undefined },
    { coordinates: { setId: " ", setName: 7, seriesId: null } },
    { coordinates: { other: "a" } },
  ])
    await carry(bench, propose, { ...mapped, ...given }, "refused");
  const one = await proposed({}, 1);
  await proposed({ providerKey: " TCGdex ", unitKey: "AGENTS", autoAccept: false }, 0);
  const sure = await proposed({ unitKey: "sure", confidence: "high", autoAccept: true, reason: ` ${words} ` }, 2);
  const another = { unitKey: "sure", coordinates: { setId: "base2", setName: "Base 2" } };
  const inUse = "This provider unit has a mapping that is already accepted. Accept the new one at once to replace it.";
  const onlyProposed = "This Scope Record is only proposed. Accept its proposal first, then map the Scope Record.";
  await carry(bench, propose, { ...mapped, ...another }, inUse);
  await carry(bench, propose, { ...mapped, scopeRecordId: "proposed-scope-agents", autoAccept: true }, onlyProposed);
  await proposed({ ...another, autoAccept: true }, 2);
  await proposed({ ...another, autoAccept: true }, 0);
  const decide = (intent: string, mappingIds: readonly string[], says: string | null, added = 0, reason = "a") =>
    carry(bench, review, { intent, mappingIds, reason }, says, added);
  for (const intent of ["", "ACCEPT", "drop"]) await decide(intent, [one], "refused");
  await decide("accept", [], "refused");
  await decide("accept", ["missing"], "refused");
  await decide("accept", [` ${one}`], "refused");
  await decide("reject", [one], "refused", 0, " ");
  await decide("revoke", [one], "refused");
  await decide("reject", [one, one], null, 1);
  await decide("reject", [one], null);
  await decide("accept", [one, sure], null, 1);
  await decide("revoke", [one], null, 1);
  await sameKept(bench, "what was kept of providers", 58);
  await sameKeys(bench, "the keys of providers", 29);
}

/** The rows of one operator are those of the one who asks here, and the other way round. */
const swaps: Readonly<Record<string, string>> = {
  [id("usr", 9)]: id("usr", 1),
  [id("usr", 1)]: id("usr", 9),
  [accounts.platform]: accounts.owner,
  [accounts.owner]: accounts.platform,
};
const swapped = (row: Row): Row => {
  const said = JSON.stringify(row.event_context ?? null);
  const turned = said.replace(new RegExp(Object.keys(swaps).join("|"), "g"), (one) => swaps[one]!);
  return { ...row, event_context: JSON.parse(turned) as unknown };
};
const reviewJobs = "catalog_source_observation_bulk_review_jobs";

/** Work on many sets or observations that somebody stops, lets go on or tries again. */
export async function works(bench: Bench) {
  await addTo(bench, importJobs, imports.map(swapped));
  await addTo(bench, batches, batched.map(swapped));
  await addTo(bench, units, sets);
  const [cancel, resumed, retry] = [
    "catalog.cancel-scope-sync-batch",
    "catalog.resume-scope-sync-batch",
    "catalog.retry-scope-sync-unit",
  ] as const;
  const missing = "Scope Sync Batch not found.";
  const held =
    "Scope Sync Batch job_batch_p_holder is still importing one of these sets from Scrydex. Wait until it has finished, or cancel it first.";
  const batch = (name: string) => ({ batchId: ` job_batch_${name}` });
  const set = (name: string, n: number) => ({ ...batch(name), scopeRecordId: `csr_${n} ` });
  for (const [tool, given, says] of [
    [resumed, batch("open"), null],
    [retry, set("open", 6), null],
    [retry, set("open", 5), null],
    [retry, set("open", 99), null],
    [cancel, batch("open"), null],
    [cancel, batch("open"), null],
    [retry, set("open", 1), null],
    [resumed, batch("open"), null],
    [cancel, batch("empty"), null],
    [cancel, batch("done"), null],
    [resumed, batch("done"), null],
    [resumed, batch("failed"), null],
    [retry, set("text", 1), null],
    [resumed, batch("p_beside"), held],
    [retry, set("p_beside", 50), held],
    [retry, set("p_beside", 51), null],
    [cancel, batch("of_user"), missing],
    [resumed, batch("of_account"), missing],
    [retry, set("of_account", 1), missing],
    [cancel, batch("of_tenant"), null],
    [cancel, batch("none"), missing],
    [cancel, { batchId: " " }, "batchId is required."],
    [retry, { ...batch("open"), scopeRecordId: "" }, "scopeRecordId is required."],
    [retry, { batchId: "", scopeRecordId: "" }, "batchId is required."],
  ] as const)
    await carry(bench, tool, given, says);

  const rows = reviews.map(([, , row]) => swapped(row));
  await addTo(bench, reviewJobs, rows);
  const nowhere = "Candidate review job not found.";
  const over = (status: string) => `Candidate review job already ended as ${status}.`;
  for (const [name, says] of [
    ["candidate", null],
    ["candidate", null],
    ["candidate_defer", null],
    ["candidate_open", null],
    ["candidate_applied", over("completed")],
    ["candidate_failed", over("failed")],
    ["candidate_cancelled", null],
    ["candidate_cancelled_early", null],
    ["open", nowhere],
    ["none", nowhere],
  ] as const)
    await carry(bench, cancelJob, { jobId: ` job_seen_${name} ` }, says);
  await carry(bench, cancelJob, { jobId: " " }, "jobId is required.");
  const everyOther = rows.filter((row) => !String(row.job_kind).startsWith("merge-candidate"));
  for (const row of everyOther.slice(0, 4)) await carry(bench, cancelJob, { jobId: row.job_id }, nowhere);
  await sameKept(bench, "what was kept of work", 60);
  await sameKeys(bench, "the keys of work", 30);
}

/** Where the Catalog fails, nobody knows what came of the change, and its key stays used. */
export async function failures(bench: Bench) {
  const mine = operator(bench);
  for (const [table, tool, given] of [
    ["catalog_provider_refresh_schedule", pause, { providerKey: "tcgdex" }],
    [batches, "catalog.cancel-scope-sync-batch", { batchId: "job_batch_one" }],
    [reviewJobs, cancelJob, { jobId: "job_seen_candidate" }],
    ["event_store_events", propose, { ...mapped, unitKey: "failing" }],
    ["event_store_events", replace, { containerCatalogItemId: item.held, expectedVersion: 3, lines: [] }],
    ["event_store_events", "catalog.archive-product-measure-profile", { profileId: shirt.profileId }],
  ] as const) {
    const ask = asks(tool, given, mine);
    await everywhere(bench, [`ALTER TABLE ${table} RENAME TO ${table}_away`]);
    const its = `${tool} without ${table}`;
    expected(bench, its, await alike(bench, its, 200, ask), `${internal} ${unknown}`);
    await everywhere(bench, [`ALTER TABLE ${table}_away RENAME TO ${table}`]);
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  }
  await sameKept(bench, "what was kept of failures", 6);
  await sameKeys(bench, "the keys of failures", 6);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  const all = (table: string, order: string) => `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`;
  const more = {
    sizes: all("catalog_product_measure_profiles", "profile_id"),
    "when providers are read": all("catalog_provider_refresh_schedule", "provider_key"),
    batches: all(batches, "batch_id"),
    "sets of batches": all(units, "batch_id, ordinal"),
    imports: all(importJobs, "job_id"),
    "review jobs": all(reviewJobs, "job_id"),
    "events of review jobs": all("catalog_source_observation_bulk_review_job_events", "job_id, sequence"),
  };
  for (const [name, sql] of Object.entries({ ...tables, ...more }))
    await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
  for (const side of sides) {
    const { rows } = await databases.on(side, "catalog").query(more["events of review jobs"]);
    compare.note(`events of review jobs, ${side}`, rows.length > 0 ? null : "are none");
  }
}

/** One key changes something once, however many ask at once. */
export async function crowds(bench: Bench) {
  const ask = asks(propose, { ...mapped, unitKey: "at once" }, operator(bench))("native");
  const before = await events(bench, "native", "catalog");
  const crowd = Array.from({ length: 8 }, () => ask);
  const once = await atOnce(bench, "one key many times", [200], crowd);
  const odd = once.map((native) => wrong({ native, typescript: native }));
  found(bench, "what else is told of one key", odd.filter((it) => it !== null && it !== inProgress).length, 0);
  found(bench, "the events of one key", await events(bench, "native", "catalog"), before + 1);
  await forget(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    const some = [preview, pause, cancelJob] as const;
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? changes : some) {
        const its = `${tool} for the ${name} ${when}`;
        const mayRead = isOperator && name !== "agent without operations";
        const may = mayRead && (name !== "agent that reads" || tool === preview);
        const answers = await alike(bench, its, 200, asks(tool, ofNothing[tool], headers));
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await forget(bench);
}

/** No log says what an operator wrote or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, said] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, words, "Too many", "changed 1"])
      compare.note(name, said.includes(one) ? "holds what it must not" : null);
}
