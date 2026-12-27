import { everyCaller, type Bench } from "./bench";
import { dimension, field, option } from "./catalog-fixtures";

const about = { key: "new", name: "New", valueType: "string", behavior: {} };

/** Each route is asked for what is not there, so nothing changes. */
export async function callers(bench: Bench) {
  const ofDimension = `/dimensions/${dimension.missing}`;
  const ofOption = `${ofDimension}/options/${option(999)}`;
  const ofField = `/fields/${field.missing}`;
  await everyCaller(bench, "catalog.view", [
    ["GET", "/dimensions?limit=1", 200],
    ["GET", ofDimension, 404],
    ["GET", "/fields?limit=1", 200],
    ["GET", ofField, 404],
  ]);
  const behavior = { filterable: true, searchable: true, sortable: true };
  await everyCaller(bench, "catalog.manage", [
    ["POST", "/dimensions", 400],
    ["POST", "/dimensions/bulk-lifecycle/preview", 400],
    ["PUT", ofDimension, 400, { body: about }],
    ["POST", `${ofDimension}/options`, 400],
    ["PUT", `${ofDimension}/options/order`, 400],
    ["PUT", ofOption, 400, { body: { code: "a", label: "A" } }],
    ["POST", `${ofOption}/deprecate`, 400],
    ["POST", `${ofOption}/reactivate`, 400],
    ["POST", `${ofDimension}/activate`, 400],
    ["POST", `${ofDimension}/deprecate`, 400],
    ["POST", `${ofDimension}/archive`, 400],
    ["POST", "/fields", 400],
    ["POST", "/fields/bulk-lifecycle/preview", 400],
    ["PUT", ofField, 400, { body: { ...about, behavior } }],
    ["POST", `${ofField}/activate`, 400],
    ["POST", `${ofField}/deprecate`, 400],
    ["POST", `${ofField}/archive`, 400],
  ]);
}

/** Everything a list can be held to, and every way to write a number of rows. */
export async function lists(bench: Bench) {
  const { compare, at } = bench;
  const listed = async (query: string) => {
    for (const path of ["/dimensions", "/fields"])
      await compare.same(`${path}${query}`, 200, at(`${path}${query}`, "platform admin"));
  };
  for (const query of [
    "",
    "?",
    "?limit=2",
    "?limit=1000",
    "?limit=0",
    "?limit=-3",
    "?limit=0.5",
    "?limit=2.9",
    "?limit=ten",
    "?limit=",
    "?limit=%203%20",
    "?limit=0x3",
    "?limit=1e1",
    "?limit=1_0",
    "?limit=Infinity",
    "?limit=2&limit=3",
    "?limit=3&offset=2",
    "?offset=5",
    "?offset=-1",
    "?offset=1.9",
    "?offset=9999",
    "?offset=1e300",
    "?offset=five",
    "?status=draft",
    "?status=active",
    "?status=archived",
    "?status=Draft",
    "?status=none",
    "?status=",
    "?status=%20draft",
    "?status=draft&status=active",
    "?valueKind=numeric",
    "?valueKind=ordered&status=active&search=cond",
    "?valueType=number",
    "?valueType=string&limit=500",
    "?filterable=true",
    "?filterable=false&limit=5",
    "?filterable=TRUE&limit=5",
    "?filterable=1&limit=5",
    "?searchable=true&sortable=false",
    "?sortable=true",
    "?unknown=1&=2&&",
  ])
    await listed(query);
  for (const search of [
    "condition",
    "COND",
    "size",
    "set",
    "filler-0",
    "Field filler",
    "%",
    "_",
    "\\",
    "%_",
    "100%_a\\b",
    "\u201coff\u201d",
    "' OR 1=1 --",
    " ",
    " set",
    "\u72b6\u614b",
    "\u{1f409}",
    "a".repeat(2_000),
  ])
    await listed(`?search=${encodeURIComponent(search)}`);
  for (const search of ["a+b", "a%2Bb", "%zz", "%E0%A4%A"]) await listed(`?search=${search}`);
}

export async function details({ compare, at }: Bench) {
  for (const [name, ids] of [
    ["dimensions", dimension],
    ["fields", field],
  ] as const)
    for (const [which, id] of Object.entries(ids))
      await compare.same(
        `${name}: ${which}`,
        which === "missing" ? 404 : 200,
        at(`/${name}/${id}?limit=0`, "platform admin"),
      );
  // A detail does not ask whether its id could be one.
  for (const id of ["bulk-lifecycle", "DIM_1", field.active, dimension.draft.toLowerCase(), "a%20b", "%22"])
    await compare.same(`dimension ${id}`, 404, at(`/dimensions/${id}`, "platform admin"));
}

/** What would happen to the records named, or to all that a list holds. */
export async function previews({ compare, at }: Bench) {
  const kinds = { dimensions: dimension, fields: field } as const;
  for (const [kind, ids] of Object.entries(kinds)) {
    const ask = (name: string, status: number, body: unknown) =>
      compare.same(
        `${kind}: ${name}`,
        status,
        at(`/${kind}/bulk-lifecycle/preview`, "platform admin", { method: "POST", body }),
      );
    const every = Object.values(ids);
    for (const action of ["activate", "deprecate", "archive"]) {
      await ask(`${action} what is named`, 200, { action, selection: { mode: "ids", ids: every } });
      for (const query of [
        {},
        null,
        [],
        "draft",
        { status: "draft" },
        { status: " active " },
        { search: " a " },
        { search: "100%" },
        { filterable: "true", valueKind: "ordered" },
        { sortable: "yes", status: 7 },
        { valueType: "string", valueKind: "numeric" },
      ])
        await ask(`${action} what ${JSON.stringify(query)} lists`, 200, {
          action,
          selection: { mode: "filter", query, ids: every },
        });
    }
    await ask("one that is named again", 200, {
      action: "activate",
      selection: { ids: [` ${every[2]} `, every[0], every[2], "", " ", 7, null, "nothing"] },
    });
    for (const [name, body] of [
      ["no action", { selection: { ids: every } }],
      ["an action that is nothing", { action: null, selection: { ids: every } }],
      ["an unknown action", { action: "publish", selection: { ids: every } }],
      ["another case", { action: "Activate", selection: { ids: every } }],
      ["a number for an action", { action: 1.5, selection: { ids: every } }],
      ["a list for an action", { action: ["activate", null, [1]], selection: {} }],
      ["an object for an action", { action: {}, selection: {} }],
      ["no selection", { action: "activate" }],
      ["a selection that is nothing", { action: "activate", selection: null }],
      ["a text for a selection", { action: "activate", selection: "filter" }],
      ["a list for a selection", { action: "activate", selection: every }],
      ["another mode", { action: "activate", selection: { mode: "all", query: {} } }],
      ["no ids", { action: "activate", selection: { mode: "ids", ids: [] } }],
      ["a text for ids", { action: "activate", selection: { ids: every[0] } }],
      ["only blanks", { action: "activate", selection: { ids: [" ", ""] } }],
      ["a list that holds nothing", { action: "activate", selection: { mode: "filter", query: { status: "none" } } }],
      ["a list for a body", []],
      ["a number for a body", 7],
      ["a body cut short", '{"action":"activate"'],
      ["no body", ""],
    ] as const)
      await ask(name, 400, body);
    await ask("an action in a list", 200, { action: ["activate"], selection: { ids: every } });
  }
}
