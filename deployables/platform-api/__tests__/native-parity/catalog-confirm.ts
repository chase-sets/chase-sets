import { everyCaller, type Bench } from "./bench";
import { changing } from "./catalog-changes";
import { unreadable } from "./catalog-decisions";
import {
  blueprint,
  category,
  component,
  dimension,
  field,
  item,
  referenceRecord,
  referenceType,
} from "./catalog-fixtures";
import { readable, type Answers } from "./compare";
import { sides, type Side } from "./databases";

const admin = "platform admin";
const jobOf = (answers: Answers, side: Side) => answers[side].json<{ jobId: string }>().jobId;
const allOf = (ids: Readonly<Record<string, string>>) => Object.values(ids);

/** A change of many records that an operator confirmed is a job, which each side stores and tells of alike. */
export async function confirmed(bench: Bench) {
  const { compare, at, databases } = bench;
  const change = changing(bench);
  const heard = await listeners(bench);
  let queued: Answers | undefined;
  // Records with one name are listed in no order that holds, on either side.
  for (const [table, name, key] of [
    ["catalog_reference_types", "name", "reference_type_id"],
    ["catalog_reference_records", "name", "reference_record_id"],
    ["catalog_admin_catalog_item_list_pages", "title", "catalog_item_id"],
  ])
    for (const side of sides)
      await databases.on(side, "catalog").query(`UPDATE ${table} SET ${name} = ${name} || ' ' || ${key}`);
  const confirm = async (
    name: string,
    status: number,
    path: string,
    body: unknown,
    more?: Parameters<typeof change>[4],
  ) => {
    const answers = await change(`confirmed: ${name}`, status, ["POST", `${path}/confirm`], body, more);
    if (status === 202) queued = answers;
  };

  for (const [kind, ids, begin] of [
    ["dimensions", dimension, "activate"],
    ["fields", field, "activate"],
    ["components", component, "activate"],
    ["blueprints", blueprint, "publish"],
    ["categories", category, "publish"],
    ["items", item, "archive"],
    ["reference-types", referenceType, "publish"],
    ["reference-records", referenceRecord, "publish"],
  ] as const) {
    const every = allOf(ids);
    const many = (name: string, status: number, body: unknown, more?: Parameters<typeof change>[4]) =>
      confirm(`${kind}, ${name}`, status, `/${kind}/bulk-lifecycle`, body, more);
    await many("what is named", 202, { action: begin, selection: { mode: "ids", ids: every } });
    await many("the same at the other host", 202, { action: begin, selection: { ids: every } }, { door: "back" });
    await many("one that is named again", 202, {
      action: begin,
      selection: { ids: [` ${every[2]} `, every[0], every[2], "", " ", 7, null, "nothing"] },
    });
    await many("what a list holds", 202, {
      action: "archive",
      selection: { mode: "filter", query: { status: " draft " }, ids: every },
    });
    await many("all there is", 202, { action: "deprecate", selection: { mode: "filter" } });
    await many("a list that holds nothing", 400, {
      action: begin,
      selection: { mode: "filter", query: { status: "none" } },
    });
    // Whether there is such an action is for the job to find out.
    for (const action of [undefined, null, "", " Nothing ", 1.5, [begin, null, [1]], {}, true])
      await many(`the action ${JSON.stringify(action)}`, 202, { action, selection: { ids: [every[0]] } });
    for (const body of ["{", "", [], 7, {}, { action: begin }, { action: begin, selection: { ids: [" "] } }])
      await many(`the body ${JSON.stringify(body)}`, 400, body);
  }
  const lifecycle = "/dimensions/bulk-lifecycle/confirm";
  for (const [name, body] of [
    ["a body that is null", "null"],
    ["an action that JavaScript cannot write", { action: { toString: 1 }, selection: { ids: [dimension.draft] } }],
    ["a text with a NUL", { action: "a\u0000", selection: { ids: [dimension.draft] } }],
  ] as const)
    await unreadable(bench, name, lifecycle, body);

  const edit = (name: string, status: number, operation: unknown, selection: unknown = { ids: [item.pack, "none"] }) =>
    confirm(`edit, ${name}`, status, "/items/bulk-edit", { operation, selection });
  for (const operation of [
    { action: "assignBlueprint", blueprintId: ` ${blueprint.active} `, tags: ["a"] },
    { action: "assignBlueprint", blueprintId: 7 },
    { action: "assignCategory", categoryId: category.active, blueprintId: blueprint.active },
    { action: "removeCategory", categoryId: " " },
    { action: "setTags", tags: [" b", 7, null, "a", "b", ""] },
    { action: ["mergeTags"], tags: "a" },
    { action: "clearTags", tags: ["a"] },
  ])
    await edit(JSON.stringify(operation), 202, operation);
  await edit("what a list holds", 202, { action: "clearTags" }, { mode: "filter", query: { status: "draft" } });
  for (const operation of [undefined, null, [], "clearTags", {}, { action: "publish" }, { action: "cleartags" }])
    await edit(JSON.stringify(operation), 400, operation);
  await edit("an unknown one of nothing", 400, { action: "publish" }, { ids: [] });
  await edit("nothing", 400, { action: "clearTags" }, null);

  const remove = (name: string, status: number, selection: unknown) =>
    confirm(`removal, ${name}`, status, "/items/bulk-remove-drafts", { selection });
  await remove("what is named", 202, { ids: [item.pack, ` ${item.box}`, "none", item.pack] });
  await remove("what a list holds", 202, { mode: "filter", query: { status: "draft" } });
  await remove("nothing", 400, { ids: [] });
  await remove("a list that holds nothing", 400, { mode: "filter", query: { status: "none" } });

  const publish = "/items/bulk-publish";
  await confirm("publication", 202, publish, { itemIds: [item.pack, 7, ` ${item.box}`, "", "none", item.pack] });
  await confirm("publication at the other host", 202, publish, { itemIds: [item.pack] }, { door: "back" });
  await confirm(
    "publication that is traced",
    202,
    publish,
    { itemIds: [item.pack], selection: { ids: [item.box] } },
    { headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", tracestate: "vendor=1" } },
  );
  await everyCaller(bench, "catalog.manage", [
    ["POST", `${publish}/confirm`, 202, { body: { itemIds: [item.missing] } }],
  ]);
  for (const body of [
    "{",
    "null",
    {},
    [],
    { itemIds: item.pack },
    { itemIds: [" ", 7] },
    { selection: { ids: [item.pack] } },
  ])
    await unreadable(bench, `publication of ${JSON.stringify(body)}`, `${publish}/confirm`, body);

  const last = queued!;
  for (const door of ["front", "back"] as const)
    await compare.same(
      `the last one at the ${door}`,
      200,
      (side) => at(`/bulk-authoring-jobs/${jobOf(last, side)}`, admin),
      { door },
    );

  const of = (side: Side) => databases.on(side, "catalog");
  // Each side gives its jobs ids of its own, so they are told apart by when they were stored.
  for (const [name, table, order] of [
    ["jobs", "jobs", "created_at, job_id"],
    ["events of jobs", "job_events", "created_at, job_id, sequence"],
    ["units of work", "work_units", "created_at, job_id, unit_id"],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM catalog_authoring_bulk_${table} row ORDER BY ${order}`;
    compare.note(name, (await compare.rows(name, of, sql)) > 0 ? null : "are none");
  }
  await heard((typescript, native) => {
    compare.note("what is told of jobs", typescript.length > 100 ? null : `is told ${typescript.length} times`);
    compare.note(
      "what is told of jobs",
      typescript.length === native.length ? null : `${typescript.length} and ${native.length} times`,
    );
    for (const [n, text] of typescript.entries())
      compare.note(`what is told of job ${n}`, compare.twins.difference(readable(text), readable(native[n] ?? "")));
  });
}

type Listener = Readonly<{
  query: (sql: string) => Promise<unknown>;
  on: (event: "notification", listener: (told: Readonly<{ payload?: string }>) => void) => unknown;
  release: () => void;
}>;

/** Hears what either side tells those who wait for a job. */
async function listeners({ databases }: Bench) {
  const heard = await Promise.all(
    sides.map(async (side) => {
      const client = (await databases.on(side, "catalog").connect()) as unknown as Listener;
      const told: string[] = [];
      client.on("notification", ({ payload }) => told.push(payload ?? ""));
      await client.query("LISTEN durable_job_events");
      return { client, told };
    }),
  );
  return async (look: (typescript: readonly string[], native: readonly string[]) => void) => {
    // An answer comes after everything that was told before it.
    for (const { client } of heard) await client.query("UNLISTEN *");
    look(heard[0]!.told, heard[1]!.told);
    for (const { client } of heard) client.release();
  };
}
