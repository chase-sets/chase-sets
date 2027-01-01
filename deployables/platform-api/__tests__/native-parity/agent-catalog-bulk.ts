import { sameKept } from "./agent-call-logs";
import { call, expected, nobody, same, told, unavailable, wrong } from "./agent-calls";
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
import { accounts } from "./callers";
import { blueprint, category, component, field, item } from "./catalog-fixtures";
import type { Answers } from "./compare";
import { sides, type Side } from "./databases";

/** What an operator agrees to, in the words of each. */
const sentences = {
  "catalog.confirm-bulk-publish-catalog-items": "Confirm Bulk Publish Catalog Items.",
  "catalog.confirm-bulk-catalog-item-lifecycle": "Confirm Bulk Catalog Item Lifecycle.",
  "catalog.confirm-bulk-catalog-item-edit": "Confirm Bulk Catalog Item Edit.",
  "catalog.confirm-bulk-blueprint-lifecycle": "Confirm Bulk Blueprint Lifecycle.",
  "catalog.confirm-bulk-category-lifecycle": "Confirm Bulk Category Lifecycle.",
} as const;
type Confirm = keyof typeof sentences;
const { asks, alike } = changesOf("catalog", sentences, told);

const named = (...ids: readonly unknown[]) => ({ selection: { mode: "ids", ids } });
const matching = (query: Row) => ({ selection: { mode: "filter", query } });

/** What is asked of many at once: how it is previewed, how it is confirmed, and what it does. */
const [publish, archive, edit, blueprints, categories] = [
  {
    preview: "catalog.preview-bulk-publish-catalog-items",
    confirm: "catalog.confirm-bulk-publish-catalog-items",
    does: {},
    one: item.missing,
    id: "catalogItemId must start with cat_.",
  },
  {
    preview: "catalog.preview-bulk-catalog-item-lifecycle",
    confirm: "catalog.confirm-bulk-catalog-item-lifecycle",
    does: { action: "archive" },
    one: item.missing,
    id: "catalogItemId must start with cat_.",
  },
  {
    preview: "catalog.preview-bulk-catalog-item-edit",
    confirm: "catalog.confirm-bulk-catalog-item-edit",
    does: { operation: { action: "clearTags" } },
    one: item.missing,
    id: "catalogItemId must start with cat_.",
  },
  {
    preview: "catalog.preview-bulk-blueprint-lifecycle",
    confirm: "catalog.confirm-bulk-blueprint-lifecycle",
    does: { action: "publish" },
    one: blueprint.missing,
    id: "blueprintId must start with bpr_.",
  },
  {
    preview: "catalog.preview-bulk-category-lifecycle",
    confirm: "catalog.confirm-bulk-category-lifecycle",
    does: { action: "publish" },
    one: category.missing,
    id: "categoryId must start with ctg_.",
  },
] as const satisfies readonly Readonly<{ preview: string; confirm: Confirm; does: Row; one: string; id: string }>[];
const works = [publish, archive, edit, blueprints, categories] as const;
type Work = (typeof works)[number];
/** Items are published by their ids alone. */
const confirms = (work: Work, ids: readonly unknown[]): Row =>
  work === publish ? { itemIds: ids } : { ...work.does, ...named(...ids) };
/** What both tools of each take, about a record that is not there. */
const fitting = (work: Work) =>
  [
    [work.preview, { ...work.does, ...named(work.one) }],
    [work.confirm, confirms(work, [work.one])],
  ] as const;
const isConfirm = (tool: string): tool is Confirm => tool in sentences;
/** A call of either kind, a confirmation under a key of its own. */
const asking = (tool: string, given: Row, headers: Readonly<Record<string, string>>) =>
  isConfirm(tool) ? asks(tool, given, headers) : () => call(tool, given, headers);

const jobs = "catalog_authoring_bulk_jobs";
async function jobsOf({ databases }: Bench, side: Side = "native") {
  const { rows } = await databases
    .on(side, "catalog")
    .query<{ jobs: number }>(`SELECT count(*)::int AS jobs FROM ${jobs}`);
  return rows[0]!.jobs;
}
const jobIn = (answers: Answers, side: Side) => content(answers[side])?.jobId;

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await jobsOf(bench);
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const [tool, given] of works.flatMap(fitting)) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, asking(tool, given, headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  found(bench, "the jobs of who may not", await jobsOf(bench), before);
  await sameKept(bench, "what was kept of every caller", 100);
  await granted(bench, 1, "platform-admin", accounts.owner);
}

/** Asks what would come of it. What is told is compared, and `words` are those of a refusal. */
async function preview(bench: Bench, work: Work, given: Row, words?: string | null) {
  const its = `${work.preview} given ${JSON.stringify(given).slice(0, 200)}`;
  const answers = await same(bench.compare, its, 200, call(work.preview, given, operator(bench)));
  if (words !== undefined) expected(bench, its, answers, words);
  return answers;
}

let confirmed = 0;
/**
 * Confirms a change, and again at the other host. `wanted` is how many records its job has, or null for a refusal.
 * The second answer is the first, and there is no other job.
 */
async function confirm(bench: Bench, work: Work, given: Row, wanted: number | string | null) {
  const its = `${work.confirm} given ${JSON.stringify(given).slice(0, 200)}`;
  const door = doors[(confirmed += 1) % 2]!;
  const ask = asks(work.confirm, given, operator(bench));
  const before = await jobsOf(bench);
  const answers = await alike(bench, its, 200, ask, door);
  if (typeof wanted === "number") {
    expected(bench, its, answers, null);
    const { status, progress } = (content(answers.native) ?? {}) as { status?: string; progress?: { total?: number } };
    found(bench, its, `${status} ${progress?.total}`, `queued ${wanted}`);
  } else if (wanted === null) bench.compare.note(its, wrong(answers) === null ? "is not refused" : null);
  else expected(bench, its, answers, wanted);
  if (wrong(answers)?.startsWith(internal)) bench.compare.note(its, "failed");
  const added = typeof wanted === "number" ? 1 : 0;
  found(bench, `${its}: its jobs`, (await jobsOf(bench)) - before, added);
  const again = await alike(bench, `${its}, again`, 200, ask, door === "front" ? "back" : "front");
  for (const side of sides) {
    found(bench, `${its}, again at ${side}`, jobIn(again, side) === jobIn(answers, side), true);
    found(bench, `${its}, again: the jobs of ${side}`, (await jobsOf(bench, side)) - before, added);
  }
}

/** What is refused before anything is looked for. */
export async function misfits(bench: Bench) {
  const other = component.active;
  for (const work of works) {
    const { does, one, id } = work;
    const ofItems = work.one === item.missing;
    const both = async (selection: unknown, words?: string) => {
      const given = { ...does, selection };
      await preview(bench, work, given, words);
      if (work !== publish) await confirm(bench, work, given, words ?? null);
    };
    for (const odd of ["", " ", "nothing", other, one.toUpperCase()]) {
      await both({ mode: "ids", ids: [one, odd] }, id);
      await confirm(bench, work, confirms(work, [odd]), id);
    }
    for (const selection of [
      undefined,
      null,
      {},
      [],
      "ids",
      { mode: "ids" },
      { mode: "filter" },
      { mode: "all" },
      { mode: "ids", ids: [one], more: 1 },
      { mode: "ids", ids: [7] },
      { mode: "ids", ids: one },
      { mode: "filter", query: { more: "1" } },
      { mode: "filter", query: { status: 1 } },
      { mode: "filter", query: null },
      { mode: "ids", ids: [one], query: {} },
      { mode: "ids", query: {} },
      { mode: "filter", ids: [one], query: {} },
      { mode: "filter", ids: [one] },
    ])
      await both(selection);
    await confirm(bench, work, confirms(work, []), null);
    if (ofItems) await both({ mode: "ids", ids: [] });
    await confirm(bench, work, { ...confirms(work, [one]), more: 1 }, null);
    await confirm(bench, work, {}, null);
    await confirm(bench, work, { ...confirms(work, [one]), confirmed: false }, null);
    await preview(bench, work, {});
    await preview(bench, work, { ...does, ...named(one), confirmed: true });
  }
  for (const work of [archive, blueprints, categories])
    for (const action of [undefined, null, "", "remove", "Publish", 1, ...(work === archive ? ["publish"] : [])]) {
      await preview(bench, work, { ...named(work.one), action });
      await confirm(bench, work, { ...named(work.one), action }, null);
    }
  for (const operation of [
    undefined,
    null,
    {},
    { action: "publish" },
    { action: "assignBlueprint" },
    { action: "assignBlueprint", blueprintId: other },
    { action: "assignBlueprint", blueprintId: blueprint.active, tags: [] },
    { action: "assignCategory", categoryId: "" },
    { action: "removeCategory", blueprintId: blueprint.active },
    { action: "setTags" },
    { action: "setTags", tags: "a" },
    { action: "mergeTags", tags: ["a", 1] },
    { action: "clearTags", tags: ["a"] },
  ]) {
    await preview(bench, edit, { ...named(item.plain), operation });
    await confirm(bench, edit, { ...named(item.plain), operation }, null);
  }
  await sameKept(bench, "what was kept of misfits", 300);
  await sameKeys(bench, "the keys of misfits", 50);
}

/** What stands in the way of each, by its id and by what a list holds. */
export async function previews(bench: Bench) {
  await distinct(bench);
  const noTags = { action: "mergeTags", tags: [] };
  const operations = [
    { action: "assignBlueprint", blueprintId: ` ${blueprint.active} ` },
    { action: "assignBlueprint", blueprintId: blueprint.missing },
    { action: "assignCategory", categoryId: category.active },
    { action: "removeCategory", categoryId: category.archived },
    { action: "setTags", tags: [" b", "a", "b", ""] },
    noTags,
    { action: "clearTags" },
  ];
  const does = (work: Work): readonly Row[] =>
    work === publish
      ? [{}]
      : work === edit
        ? operations.map((operation) => ({ operation }))
        : work === archive
          ? [archive.does]
          : ["publish", "deprecate", "archive"].map((action) => ({ action }));
  for (const work of works) {
    const all = Object.values(work.one === item.missing ? item : work === blueprints ? blueprint : category);
    for (const change of does(work)) {
      const says = change.operation === noTags ? "Bulk tag edits require at least one tag." : null;
      await preview(bench, work, { ...change, ...named(...all) }, says);
      await preview(bench, work, { ...change, ...named(` ${all[1]}\u00a0`, all[0], all[1]) }, says);
      for (const query of [{}, { status: " draft " }, { status: "active", search: "" }])
        await preview(bench, work, { ...change, ...matching(query) }, says);
      await preview(bench, work, { ...change, ...matching({ status: "none" }) });
    }
  }
  for (const query of [
    { search: "Kept" },
    { blueprintId: blueprint.active },
    { tag: "foil", language: "en" },
    { source: "parity" },
    { blueprintState: "missing" },
    { hasImages: "true", hasSourceReferences: "false" },
    { missingRequiredFields: "true" },
    { missingRequiredFields: "false", status: "draft" },
    { hasImages: "yes" },
  ])
    for (const work of [publish, archive, edit]) await preview(bench, work, { ...work.does, ...matching(query) });
  for (const query of [
    { hasComponents: "true" },
    { hasFieldRules: "false", hasDimensionRules: "true" },
    { search: "%" },
  ])
    await preview(bench, blueprints, { ...blueprints.does, ...matching(query) });
  for (const query of [{ parentCategoryId: ` ${category.active}` }, { hierarchy: "root" }, { hierarchy: "none" }])
    await preview(bench, categories, { ...categories.does, ...matching(query) });
  for (const work of [blueprints, categories]) await preview(bench, work, { ...work.does, ...named() });
  await sameKept(bench, "what was kept of previews", 60);
}

/** Records with one name are listed in no order that holds, on either side. */
async function distinct({ databases }: Bench) {
  for (const side of sides)
    await databases
      .on(side, "catalog")
      .query("UPDATE catalog_admin_catalog_item_list_pages SET title = title || ' ' || catalog_item_id");
}

/** A change of many records that an operator's agent confirmed is a job, which each side stores and tells of alike. */
export async function confirming(bench: Bench) {
  const both = [item.pack, ` ${item.box}`, item.missing, item.pack];
  await confirm(bench, publish, { itemIds: both }, 3);
  await confirm(bench, archive, { ...archive.does, ...named(...both) }, 3);
  await confirm(bench, archive, { ...archive.does, ...matching({ status: "none" }) }, null);
  for (const [work, all] of [
    [blueprints, Object.values(blueprint)],
    [categories, Object.values(category)],
  ] as const) {
    for (const action of ["publish", "deprecate", "archive"])
      await confirm(bench, work, { action, ...named(...all, ` ${all[0]}`) }, all.length);
    await confirm(bench, work, { ...work.does, ...matching({ status: "none" }) }, null);
  }
  for (const operation of [
    { action: "assignBlueprint", blueprintId: ` ${blueprint.active} ` },
    { action: "assignCategory", categoryId: category.active },
    { action: "removeCategory", categoryId: category.missing },
    { action: "setTags", tags: [" b", "a", "b", ""] },
    { action: "mergeTags", tags: [] },
    { action: "clearTags" },
  ])
    await confirm(bench, edit, { operation, ...named(...both) }, 3);
  for (const work of [archive, edit, blueprints, categories]) {
    const { matched } = await drafts(bench, work);
    await confirm(bench, work, { ...work.does, ...matching({ status: " draft " }) }, matched);
  }
  await sameKept(bench, "what was kept of confirmations", 40);
  await sameKeys(bench, "the keys of confirmations", 20);
}
const listed = {
  items: ["catalog_admin_catalog_item_list_pages", "catalog_item_id", "title"],
  blueprints: ["catalog_blueprints", "blueprint_id", "key"],
  categories: ["catalog_admin_category_list_pages", "category_id", "key"],
} as const;
const listOf = (work: Work) =>
  listed[work === blueprints ? "blueprints" : work === categories ? "categories" : "items"];
async function drafts({ databases }: Bench, work: Work) {
  const [table] = listOf(work);
  const { rows } = await databases
    .on("native", "catalog")
    .query<{ matched: number }>(`SELECT count(*)::int AS matched FROM ${table} WHERE status = 'draft'`);
  return rows[0]!;
}

/** A filter of Blueprints or Categories is read page by page, up to so many. */
export async function pages(bench: Bench) {
  const { databases } = bench;
  for (const work of [blueprints, categories] as const) {
    const [table, id, key] = listOf(work);
    const kind = work.one.slice(0, 3);
    // What is listed of a Category goes with the Category.
    const filled = work === categories ? ["catalog_categories", table] : [table];
    const add = async (from: number, to: number) => {
      for (const side of sides)
        for (const into of filled)
          await databases.on(side, "catalog").query(
            `INSERT INTO ${into} SELECT (jsonb_populate_record(one.kept, jsonb_build_object('${id}',
                '${kind}_many' || lpad(n::text, 6, '0'), '${key}', 'many ' || lpad(n::text, 6, '0'), 'status', 'draft'))).*
              FROM (SELECT kept FROM ${into} kept ORDER BY ${id} LIMIT 1) one, generate_series($1::int, $2::int) n`,
            [from, to],
          );
    };
    const many = { ...work.does, ...matching({ search: "many 0" }) };
    await add(1, 1_001);
    await preview(bench, work, many, null);
    await confirm(bench, work, many, 1_001);
    await add(1_002, 10_501);
    const plural = work === blueprints ? "Blueprint" : "Category";
    const words = `${plural} selection is incomplete or changed while paging; use explicit ids or a narrower filter.`;
    await preview(bench, work, many, words);
    await confirm(bench, work, many, words);
    for (const side of sides)
      await databases.on(side, "catalog").query(`DELETE FROM ${filled[0]} WHERE ${id} LIKE '${kind}\\_many%'`);
  }
  await sameKept(bench, "what was kept of many", 8);
  await sameKeys(bench, "the keys of many", 4);
}

/** Where the Catalog fails, nobody knows what came of the change, and its key stays used. */
export async function failures(bench: Bench) {
  const move = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "catalog").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const [table, work, given] of [
    [jobs, publish, { itemIds: [item.pack] }],
    ["catalog_authoring_bulk_job_events", blueprints, { ...blueprints.does, ...named(blueprint.active) }],
    ["catalog_admin_category_list_pages", categories, { ...categories.does, ...matching({}) }],
  ] as const) {
    const ask = asks(work.confirm, given, operator(bench));
    await move(table, `${table}_away`);
    const its = `${work.confirm} without ${table}`;
    expected(bench, its, await alike(bench, its, 200, ask), `${internal} ${unknown}`);
    await move(`${table}_away`, table);
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  }
  await sameKept(bench, "what was kept of failures", 3);
  await sameKeys(bench, "the keys of failures", 3);
}

/** Both sides have stored the same jobs, in every column. */
export async function stored({ compare, databases }: Bench) {
  // Each side gives its jobs ids of its own, so they are told apart by when they were stored.
  for (const [name, table, order] of [
    ["jobs", "jobs", "created_at, job_id"],
    ["events of jobs", "job_events", "created_at, job_id, sequence"],
    ["units of work", "work_units", "created_at, job_id, unit_id"],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM catalog_authoring_bulk_${table} row ORDER BY ${order}`;
    const rows = await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
    compare.note(name, rows > 0 ? null : "are none");
  }
}

/** One key makes one job, however many ask at once. */
export async function crowds(bench: Bench) {
  const given = { ...archive.does, ...named(item.pack) };
  const ask = asks(archive.confirm, given, operator(bench))("native");
  const before = await jobsOf(bench);
  const crowd = Array.from({ length: 8 }, () => ask);
  const once = await atOnce(bench, "one key many times", [200], crowd);
  const odd = once.map((native) => wrong({ native, typescript: native }));
  found(bench, "what else is told of one key", odd.filter((it) => it !== null && it !== inProgress).length, 0);
  found(bench, "the jobs of one key", (await jobsOf(bench)) - before, 1);
  await forget(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    const some = when === during ? works : [publish];
    for (const [name, headers] of Object.entries(callers))
      for (const [tool, given] of some.flatMap(fitting)) {
        const its = `${tool} for the ${name} ${when}`;
        const answers = await alike(bench, its, 200, asking(tool, given, headers));
        const mayRead = isOperator && name !== "agent without operations";
        const may = mayRead && (name !== "agent that reads" || !isConfirm(tool));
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
    for (const one of [...fixture.secrets, ...minted, "changed 1", field.active])
      compare.note(name, said.includes(one) ? "holds what it must not" : null);
}
