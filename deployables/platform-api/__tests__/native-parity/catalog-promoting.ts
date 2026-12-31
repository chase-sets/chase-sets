import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { changing } from "./catalog-changes";
import { unreadable } from "./catalog-decisions";
import { words } from "./catalog-fixtures";
import { observation, set } from "./catalog-promotion-fixtures";
import type { Door } from "./compare";
import { sides, type Side } from "./databases";

const preview = "/source-observations/bulk-promote/preview";
const jobs = "/source-observations/bulk-promote/jobs";
const rows = "catalog_source_observations";
const bulk = "catalog_source_observation_bulk_review";
const admin = "platform admin";

type Told = Readonly<{
  matched: number;
  eligible: number;
  previewToken: string | null;
  validation: Readonly<{
    coverage: string;
    continuation: string | null;
    coveredObservationIds: readonly string[];
    diagnostics: readonly Readonly<{ observationId: string; code: string; blocking: boolean }>[];
  }>;
}>;

export const onBoth = ({ databases }: Bench, sql: string, values: readonly unknown[] = []) =>
  Promise.all(sides.map((side) => databases.on(side, "catalog").query(sql, values)));

/** Another row like that of an observation, but for these columns and these members of what was read of its card. */
export const like = (
  bench: Bench,
  one: string,
  as: string,
  said: Readonly<Record<string, unknown>> = {},
  card: Readonly<Record<string, unknown>> = {},
) =>
  onBoth(
    bench,
    `INSERT INTO ${rows} SELECT (jsonb_populate_record(row, $2::jsonb || jsonb_build_object('normalized', row.normalized || $3::jsonb))).*
      FROM ${rows} row WHERE observation_id = $1`,
    [one, JSON.stringify({ observation_id: as, external_key: as, ...said }), JSON.stringify(card)],
  );

const looking = (bench: Bench) => async (name: string, body: unknown, door?: Door) => {
  const answers = await changing(bench)(`previewed: ${name}`, 200, ["POST", preview], body, door ? { door } : {});
  return answers.typescript.json<Told>();
};

/** What stands in the way of each observation. */
export async function shown(bench: Bench) {
  const { compare } = bench;
  const look = looking(bench);
  await everyCaller(bench, "catalog.manage", [["POST", preview, 200]]);
  const { changed, promoted, fresh, same, torn, newSet, other } = observation;
  const says = async (id: string, codes: readonly string[], draft: readonly string[] = codes) => {
    for (const [promoteAsDraft, expected] of [
      [false, codes],
      [true, draft],
    ] as const) {
      const name = `${id}${promoteAsDraft ? " as a draft" : ""}`;
      const { validation } = await look(name, { observationIds: [id], promoteAsDraft });
      const said = validation.diagnostics.map(({ code, blocking }) => (blocking ? code : `${code} for a draft`));
      compare.note(name, String(said) === String(expected) ? null : `says ${said.join(", ") || "nothing"}`);
    }
  };
  const unnamed = "display-identity-unresolvable";
  const failed = "runtime-preflight-failed";
  await says(changed, []);
  await says(promoted, []);
  await says(fresh, []);
  await says(same, []);
  await says(torn, ["ambiguous-duplicate-candidates"]);
  await says(newSet, []);
  await says(other, []);
  await says("obs_nobody_has", []);

  // The rest is only read, so a row is enough of an observation.
  const lost = "cat_00000000000000000000000000";
  await like(bench, changed, "obs_seen_lost", { promoted_catalog_item_id: lost });
  await says("obs_seen_lost", ["missing-catalog-item-target"]);
  await like(bench, changed, "obs_seen_itemless", { promoted_catalog_item_id: null });
  await like(bench, fresh, "obs_seen_unprovided", { provider_key: "nobody" });
  await says("obs_seen_unprovided", [failed]);
  await like(bench, fresh, "obs_seen_capital", { provider_key: "TCGdex" });
  await like(bench, fresh, "obs_seen_version", { source_profile_version: "v0" });
  for (const kind of [
    "magic-set-reference",
    "one-piece-set-reference",
    "lorcana-set-reference",
    "yugioh-set-reference",
  ]) {
    await like(bench, fresh, `obs_seen_${kind}`, {}, { kind });
    await says(`obs_seen_${kind}`, []);
  }
  await like(bench, fresh, "obs_seen_kindless", {}, { kind: "a" });
  await says("obs_seen_kindless", [failed]);
  const oddities: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    nameless: { cardName: " ", name: " " },
    numberless: { cardNumber: "" },
    rareless: { rarity: null },
    setless: { setName: "", setId: "" },
    seriesless: { seriesName: null, seriesId: null },
    foreign: { languageCode: "ja" },
    numbers: { cardNumber: 7, rarity: 7 },
    lists: { externalCatalogItemReferences: null, externalProductReferences: null },
    unlisted: { externalCatalogItemReferences: "a" },
    unproduced: { externalProductReferences: "a" },
    imageless: { imageUrls: null },
  };
  for (const [name, card] of Object.entries(oddities))
    for (const one of [fresh, other]) {
      const as = `obs_seen_${name}_${one === fresh ? "pokemon" : "piece"}`;
      await like(bench, one, as, {}, card);
      for (const promoteAsDraft of [false, true])
        await look(`${as} ${promoteAsDraft}`, { observationIds: [as], promoteAsDraft });
    }
  const { validation } = await look("all that is odd", { scope: { search: "Synthetic" } });
  compare.note("what is odd", validation.diagnostics.length > 0 ? null : "says nothing");

  // Without a template no item has a name, and only one that nobody sees yet may stay without.
  const templates = "UPDATE catalog_display_templates SET status = $2 WHERE status = $1";
  await onBoth(bench, templates, ["active", "resting"]);
  await says(fresh, [unnamed], [`${unnamed} for a draft`]);
  await says(newSet, [unnamed], [`${unnamed} for a draft`]);
  for (const promoteAsDraft of [false, true])
    await look(`nameless items ${promoteAsDraft}`, { observationIds: [changed, promoted, same], promoteAsDraft });
  await onBoth(bench, templates, ["resting", "active"]);

  // A withdrawn profile stops all of its cards, and nobody is told why.
  const profiles = "catalog_provider_integration_profile_versions";
  const active = "provider_key = 'tcgdex' AND profile_version = '2026.06.03'";
  await onBoth(bench, `UPDATE ${profiles} SET active = false, lifecycle = 'deprecated' WHERE ${active}`);
  await says(fresh, [failed]);
  await onBoth(bench, `UPDATE ${profiles} SET active = true, lifecycle = 'active' WHERE ${active}`);
  await says(fresh, []);
  await onBoth(bench, `DELETE FROM ${rows} WHERE observation_id LIKE 'obs_seen_%'`);
}

/** What the caller may send, and what it finds. */
export async function chosen(bench: Bench) {
  const { compare } = bench;
  const look = looking(bench);
  const { changed, promoted, fresh, torn } = observation;
  for (const body of [
    "",
    "{",
    "[]",
    '"a"',
    "7",
    {},
    { scope: null },
    { scope: [] },
    { scope: "a" },
    { observationIds: [] },
  ])
    await look(JSON.stringify(body), body);
  for (const body of [
    { observationIds: [` ${fresh} `, torn, fresh, "", null, 7, {}, [promoted]] },
    { observationIds: fresh, scope: { search: "nothing at all" } },
    { observationIds: [fresh], scope: { search: "nothing at all" } },
    { observationIds: [promoted], promoteAsDraft: "true" },
    {
      observationIds: [fresh, changed],
      confirmation: { unitKey: " a ", importScope: 7, profileVersion: "", scope: { setId: "a" } },
    },
    { observationIds: [fresh], confirmation: "a" },
    {
      scope: { search: "Synthetic", setId: set },
      confirmation: { scope: { search: " Synthetic ", expansionId: set } },
    },
  ])
    await look(JSON.stringify(body), body, "observationIds" in body ? "front" : "back");
  for (const scope of [
    { setId: set },
    { expansionId: set, setId: "nothing" },
    { setId: set, status: "eligible" },
    { setId: set, status: "observed" },
    { setId: set, status: "changed" },
    { status: "promoted" },
    { status: "rejected" },
    { provider: "tcgdex", language: "en" },
    { source: "scrydex" },
    { provider: "nobody", source: "tcgdex" },
    { language: "ja" },
    { seriesId: "synthetic" },
    { productLineId: "3" },
    { search: " Synthetic 3 " },
    { search: "%" },
    { search: 7, status: ["observed"] },
  ])
    for (const promoteAsDraft of [false, true])
      await look(JSON.stringify([scope, promoteAsDraft]), { scope, promoteAsDraft });
  await unreadable(bench, "a preview of a NUL", preview, { observationIds: ["a\u0000"] });
  await unreadable(bench, "a preview that looks for a NUL", preview, { scope: { search: "a\u0000" } });
  // Only native takes this for nothing.
  const nothing = bench.at(preview, admin, { method: "POST", body: "null" });
  await compare.alone("a preview of null", "typescript", nothing, "front", 500);
  await compare.alone("a preview of null", "native", nothing, "front", 200);

  // One preview looks at 100, and the next goes on after the last of them.
  await onBoth(
    bench,
    `INSERT INTO ${rows} SELECT (jsonb_populate_record(row, jsonb_build_object('observation_id', 'obs_paged_' || lpad(n::text, 3, '0'),
        'external_key', 'paged ' || n, 'observed_at', row.observed_at + n * interval '1 second', 'provider_key', 'paged'))).*
      FROM ${rows} row, generate_series(1, 201) n WHERE observation_id = $1`,
    [fresh],
  );
  const scope = { provider: "paged" };
  const every = Array.from({ length: 201 }, (_, n) => `obs_paged_${String(201 - n).padStart(3, "0")}`);
  for (const body of [{ scope }, { observationIds: every }]) {
    let after: string | null = null;
    for (const covered of [100, 100, 1]) {
      const { validation, previewToken } = await look(`from ${after}`, { ...body, validationAfter: after });
      const { coveredObservationIds, coverage, continuation } = validation;
      const isAsExpected =
        coveredObservationIds.length === covered && coverage === (covered === 1 ? "complete" : "partial");
      compare.note(
        `from ${after}`,
        isAsExpected && (previewToken === null) === (after !== null) ? null : "is another page",
      );
      after = continuation;
    }
  }
  for (const validationAfter of [" obs_paged_199 ", "", " ", 7, "z"])
    await look(`after ${validationAfter}`, { scope, validationAfter });
  for (const count of [100, 101]) await look(`${count} of them`, { observationIds: every.slice(0, count) });
}

/** All that a family of jobs has stored. */
export const kept = async (
  { compare, databases }: Bench,
  name: string,
  tables: readonly [jobs: string, events: string, units: string],
  least = 1,
) => {
  for (const [n, order] of [
    "created_at, job_id",
    "created_at, job_id, sequence",
    "created_at, job_id, unit_id",
  ].entries()) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${tables[n]} row ORDER BY ${order}`;
    const what = `${name}: ${tables[n]}`;
    const found = await compare.rows(what, (side) => databases.on(side, "catalog"), sql);
    compare.note(what, found >= least ? null : "is empty");
  }
};
export const reviews = [`${bulk}_jobs`, `${bulk}_job_events`, `${bulk}_work_units`] as const;
const count = (bench: Bench, name: string, least = 1) => kept(bench, name, reviews, least);

/** A promotion that somebody confirmed is left to the workers, and any other is not. */
export async function admitted(bench: Bench) {
  const { compare } = bench;
  const change = changing(bench);
  const look = looking(bench);
  const { changed, fresh, same, torn, newSet } = observation;
  await everyCaller(bench, "catalog.manage", [["POST", jobs, 409]]);
  const admit = (name: string, status: number, body: unknown, { door }: { door?: Door } = {}) =>
    change(`admitted: ${name}`, status, ["POST", jobs], body, door ? { door } : {});
  const confirmed = async (name: string, body: Readonly<Record<string, unknown>>) => {
    const { previewToken } = await look(name, body);
    compare.note(name, previewToken ? null : "has no token");
    return { ...body, previewToken };
  };
  for (const body of ["", "{", "[]", "7", {}]) await admit(JSON.stringify(body), 409, body);
  const chosen = { observationIds: [fresh, ` ${changed} `, fresh] };
  const one = await confirmed("two cards", chosen);
  for (const previewToken of [undefined, null, "", " ", 7, "a", [one.previewToken], `${one.previewToken}0`])
    await admit(`with the token ${JSON.stringify(previewToken)}`.slice(0, 40), 409, { ...one, previewToken });
  for (const [name, other] of Object.entries({
    "other cards": { observationIds: [fresh] },
    "a draft": { promoteAsDraft: true },
    "another unit": { confirmation: { unitKey: "a" } },
    "another scope confirmed": { confirmation: { scope: { setId: set } } },
    "a filter": { observationIds: [], scope: { setId: set } },
  }))
    await admit(`${name} than was confirmed`, 409, { ...one, ...other });
  await count(bench, "nothing yet", 0);

  await admit("two cards", 202, one);
  await admit("two cards again", 202, one);
  await admit("two cards at the other host", 202, one, { door: "back" });
  await admit("the token with blanks, and no filter beside ids", 202, {
    ...one,
    previewToken: ` ${one.previewToken}\n`,
    scope: { setId: "nothing" },
    validationAfter: "z",
  });
  await admit("cards in another order", 202, { ...one, observationIds: [changed, fresh] });
  // What stands in the way of a card stops that card and not the job.
  await admit("one that cannot be promoted", 202, await confirmed("a torn one", { observationIds: [torn] }));
  await admit("a draft", 202, await confirmed("a draft", { observationIds: [newSet, same], promoteAsDraft: true }));
  await admit("cards that nobody has", 202, await confirmed("nobody's", { observationIds: ["obs_nobody_has"] }));
  const confirmation = {
    unitKey: "tcgdex:pokemon",
    importScope: words,
    profileVersion: "2026.06.03",
    scope: { setId: set },
  };
  for (const scope of [
    { setId: set },
    { setId: set, status: "changed" },
    { provider: "tcgdex", language: "en", search: "Synthetic" },
    { status: "promoted" },
    { search: "nothing at all" },
    {},
    // One preview looks at the first of these alone, and the job takes them all.
    { provider: "paged" },
  ])
    await admit(JSON.stringify(scope), 202, await confirmed(JSON.stringify(scope), { scope, confirmation }));
  await unreadable(bench, "admitted: a NUL", jobs, { observationIds: ["a\u0000"], previewToken: "a" });
  await count(bench, "what was admitted");
}

const waiting = async (bench: Bench, side: Side) => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows: found } = await bench.databases
      .on(side, "catalog")
      .query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (found.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("nothing waited for the lock");
};

/** Only what is still as it was when somebody confirmed it. */
export async function moved(bench: Bench) {
  const { compare, databases, at } = bench;
  const look = looking(bench);
  const { fresh, same, newSet } = observation;
  const said = `UPDATE ${rows} SET source_record_hash = source_record_hash || $2 WHERE observation_id = $1`;
  const confirmed = async (body: Readonly<Record<string, unknown>>) => ({
    ...body,
    previewToken: (await look(JSON.stringify(body), body)).previewToken,
  });
  const admit = (name: string, status: number, body: unknown) =>
    changing(bench)(`moved: ${name}`, status, ["POST", jobs], body);
  await count(bench, "before", 0);

  const [listed, filtered] = [
    await confirmed({ observationIds: [fresh] }),
    await confirmed({ scope: { setId: set, status: "observed" } }),
  ];
  await onBoth(bench, said, [fresh, "a"]);
  await admit("a card that says something else", 409, listed);
  await admit("one of a filter that says something else", 409, filtered);

  // An item that is not of the card may change.
  const known = await confirmed({ observationIds: [newSet] });
  await onBoth(bench, "UPDATE catalog_items SET status = 'archived'");
  const shared = await confirmed({ observationIds: [same] });
  await admit("what does not change what is said of a card", 202, known);
  await onBoth(bench, `UPDATE ${rows} SET status = 'rejected' WHERE observation_id = $1`, [same]);
  await admit("a card that somebody rejected", 409, shared);
  await onBoth(bench, `UPDATE ${rows} SET status = 'observed' WHERE observation_id = $1`, [same]);
  await admit("a card that is as it was", 202, shared);

  // It waits for whoever changes a card, and then sees that its own look at Catalog is too old.
  for (const [n, body] of [
    await confirmed({ observationIds: [fresh] }),
    await confirmed({ scope: { setId: set, status: "observed" } }),
  ].entries()) {
    const ask = at(jobs, admin, { method: "POST", body });
    const statuses = await Promise.all(
      sides.map(async (side) => {
        const writer = (await databases.on(side, "catalog").connect()) as PgPoolClient;
        try {
          await writer.query("BEGIN");
          await writer.query(said, [fresh, `b${n}`]);
          const answer = compare.alone("a card that is being changed", side, ask, "front", 409);
          await waiting(bench, side);
          await writer.query("COMMIT");
          return (await answer).text;
        } finally {
          writer.release();
        }
      }),
    );
    compare.note("a card that is being changed", statuses[0] === statuses[1] ? null : statuses.join(" | "));
  }

  // All of it is stored, or nothing.
  const whole = await confirmed({ observationIds: [fresh, same] });
  const constraint = `${bulk}_work_units_no_same`;
  await onBoth(
    bench,
    `ALTER TABLE ${bulk}_work_units ADD CONSTRAINT ${constraint} CHECK (unit_id <> '${same}') NOT VALID`,
  );
  await admit("a job that cannot be stored", 500, whole);
  await onBoth(bench, `ALTER TABLE ${bulk}_work_units DROP CONSTRAINT ${constraint}`);
  await count(bench, "after");
  await admit("the same when it can", 202, whole);
  await count(bench, "at the end");
}
