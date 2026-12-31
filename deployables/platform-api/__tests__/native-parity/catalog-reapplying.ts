import { everyCaller, type Bench } from "./bench";
import { changing } from "./catalog-changes";
import { unreadable } from "./catalog-decisions";
import { observation, set } from "./catalog-promotion-fixtures";
import { kept, like, onBoth, reviews } from "./catalog-promoting";
import type { Door } from "./compare";

const reapply = "/source-observations/reapply";
const integration = "catalog_source_observation_integration";
const imports = [`${integration}_durable_jobs`, `${integration}_job_events`, `${integration}_work_units`] as const;
const admin = "platform admin";
const original = { reapplyProfileMode: "original-source-profile" };
const onePiece = "scrydex:one-piece:single-card:source-observation-import";

const doors = (bench: Bench) => ({
  again: async (name: string, status: number, body: unknown, door?: Door) => {
    const more = door ? { door } : {};
    const answers = await changing(bench)(`again: ${name}`, status, ["POST", reapply], body, more);
    return status === 202 ? answers.typescript.json<{ jobId: string }>().jobId : null;
  },
  /** Only native says why it does not take this. */
  told: async (name: string, body: unknown) => {
    const ask = bench.at(reapply, admin, { method: "POST", body });
    await bench.compare.alone(`again: ${name}`, "typescript", ask, "front", 500);
    await bench.compare.alone(`again: ${name}`, "native", ask, "front", 400);
  },
});

/** What was promoted before and is named is left to the workers once more. */
export async function renamed(bench: Bench) {
  const { again, told } = doors(bench);
  const { changed, promoted, fresh, other } = observation;
  await everyCaller(bench, "catalog.manage", [["POST", reapply, 202, { body: { observationIds: [promoted] } }]]);
  // More observations that were promoted, among them one of another provider and a set.
  const status = "promoted";
  await like(bench, other, "obs_again_piece", { status });
  await like(bench, promoted, "obs_again_foreign", { status, language_code: "ja" });
  await like(bench, other, "obs_again_set", { status }, { kind: "one-piece-set-reference" });

  for (const [name, observationIds] of Object.entries({
    "one card": [promoted],
    "two cards, one of them twice": [` ${promoted} `, changed, promoted, "", " "],
    // Only the worker looks whether it was promoted.
    "a card that was not promoted": [fresh],
    "a card that nobody has": ["obs_nobody_has"],
    "a card, and one that nobody has": ["obs_nobody_has", promoted],
    "cards of two providers, and one that nobody has": [promoted, "obs_nobody_has", "obs_again_piece"],
    "a card and a set": ["obs_again_set", "obs_again_piece"],
    "no text": [7, null, promoted],
  })) {
    await again(name, 202, { observationIds });
    await again(`${name}, as it was read`, 202, { observationIds, ...original }, "back");
  }
  const observationIds = [promoted];
  for (const reapplyProfileMode of ["current-active-profile", "a", " ", null, 7, ["original-source-profile"]])
    await again(`by ${JSON.stringify(reapplyProfileMode)}`, 202, { observationIds, reapplyProfileMode });
  for (const scope of [null, "", 0, false]) await again(`beside ${scope}`, 202, { observationIds, scope });
  // Nobody is taken to mean all that was ever promoted.
  const place = { profileKey: "one-piece-card-print-source-observation", unitKey: onePiece, search: "a" };
  for (const body of [
    {},
    ...[[], [" ", ""], "obs_1", null, 7].map((ids) => ({ observationIds: ids })),
    ...[null, {}, "a", 7, [], { provider: " " }, place].map((scope) => ({ scope })),
  ])
    for (const more of [{}, original]) await again(JSON.stringify({ ...body, ...more }), 400, { ...body, ...more });
  for (const body of ["{", "null", "[]", "7", ""]) await again(`the body ${body}`, 400, body);
  await again("a card beside a scope that names nothing", 202, { observationIds, scope: {} });
  await like(bench, promoted, "obs_again_nobodys", { provider_key: "nobody" });
  await told("a card of nobody's", { observationIds: [promoted, "obs_again_nobodys"] });
  await like(bench, promoted, "obs_again_setless", {}, { kind: "one-piece-set-reference" });
  await told("a set of a provider that has none", { observationIds: ["obs_again_setless"] });
  await kept(bench, "what is named", reviews);
}

/** All that a scope finds is left to them, as one job of its provider. */
export async function rescoped(bench: Bench) {
  const { compare } = bench;
  const { again, told } = doors(bench);
  const seen = new Set<string | null>();
  for (const scope of [
    { provider: "tcgdex" },
    { provider: " tcgdex ", setId: set },
    { provider: "tcgdex", expansionId: set, setId: "nothing", language: "en" },
    { provider: "tcgdex", language: "ja" },
    { source: "tcgdex", languageCode: "ja", seriesId: "synthetic" },
    { provider: "tcgdex", productLineId: "nothing" },
    { provider: "TCGdex" },
    { provider: "scrydex", unitKey: onePiece },
    { provider: "scrydex", ingestionUnitKey: onePiece.toUpperCase() },
    { provider: "scrydex", profileKey: "one-piece-card-print-source-observation" },
  ]) {
    const name = JSON.stringify(scope);
    const job = await again(name, 202, { scope });
    compare.note(name, seen.has(job) ? "is told an earlier job" : null);
    seen.add(job);
    // Whoever asks for it again is told of the same job, wherever they ask.
    for (const door of ["front", "back"] as const)
      compare.note(name, (await again(name, 202, { scope }, door)) === job ? null : "is told another job");
  }
  for (const scope of [{ provider: "nobody" }, { provider: "scrydex" }, { provider: "tcgdex", unitKey: "a:b:c" }])
    await again(JSON.stringify(scope), 400, { scope });
  const nothing = { provider: "tcgdex", setId: "nothing" };
  const first = await again("a scope as it was read", 202, { scope: nothing, ...original });
  const asRead = await again("a scope as it was read, twice", 202, { scope: nothing, ...original });
  compare.note("a scope as it was read, twice", asRead === first ? null : "is told another job");
  await again("all of a provider, as it was read", 202, { scope: { provider: "tcgdex" }, ...original });
  await again("a provider that nobody knows, as it was read", 202, { scope: { provider: "nobody" }, ...original });
  // The profiles that a refusal names stand in the order they were put in force, which they were together.
  await onBoth(
    bench,
    `UPDATE catalog_provider_integration_profile_versions SET activated_at = '2026-01-01'::timestamptz + length(profile_key) * interval '1 day'
      WHERE provider_key = 'lorcanajson' AND active`,
  );
  for (const scope of [{ language: "en" }, { setId: set }]) await again(JSON.stringify(scope), 400, { scope });

  // A job that ended, was given up or is another caller's does not stand for this one.
  const [jobs, , units] = imports;
  const scope = { provider: "tcgdex", setId: set, seriesId: "synthetic" };
  let last = await again("a scope", 202, { scope });
  for (const [name, change] of [
    ["ended", "status = 'completed', completed_at = now()"],
    ["failed", "status = 'failed', completed_at = now(), error_message = 'No.'"],
    ["another caller's", `event_context = jsonb_set(event_context, '{audit,performedByUserId}', '"usr_another"')`],
    ["of another version", `payload = jsonb_set(payload, '{profileSnapshot,profileVersion}', '"v0"')`],
    [
      "given up",
      `status = 'running', claimed_until = '2026-01-01', progress = jsonb_set(progress, '{phase}', '"processing"')`,
    ],
  ] as const) {
    await onBoth(bench, `UPDATE ${jobs} SET ${change} WHERE payload->'scope'->>'seriesId' = 'synthetic'`);
    const next = await again(`a scope whose job is ${name}`, 202, { scope });
    compare.note(name, next === last ? "is told the job from before" : null);
    last = next;
  }
  await unreadable(bench, "again: a NUL", reapply, { scope: { provider: "tcgdex", setId: "a\u0000" } });

  // Without a version in force nothing is stored.
  const { promoted } = observation;
  const profiles = "catalog_provider_integration_profile_versions";
  const active = "provider_key = 'tcgdex' AND active";
  await onBoth(bench, `UPDATE ${profiles} SET lifecycle = 'deprecated' WHERE ${active}`);
  await again("a provider without a profile", 400, { scope: { provider: "tcgdex" } });
  await told("a card without a profile", { observationIds: [promoted] });
  await again("a card without a profile, as it was read", 202, { observationIds: [promoted], ...original });
  await onBoth(bench, `UPDATE ${profiles} SET lifecycle = 'active' WHERE ${active}`);

  // Native stores a job with its units, or nothing.
  const constraint = `${integration}_no_unit`;
  const whole = { provider: "tcgdex", language: "en", seriesId: "synthetic" };
  await bench.databases
    .on("native", "catalog")
    .query(`ALTER TABLE ${units} ADD CONSTRAINT ${constraint} CHECK (false) NOT VALID`);
  const ask = bench.at(reapply, admin, { method: "POST", body: { scope: whole } });
  await compare.alone("again: a job that cannot be stored whole", "native", ask, "front", 500);
  await bench.databases.on("native", "catalog").query(`ALTER TABLE ${units} DROP CONSTRAINT ${constraint}`);
  await kept(bench, "what a scope finds", imports);
  await kept(bench, "what is named beside it", reviews);
}
