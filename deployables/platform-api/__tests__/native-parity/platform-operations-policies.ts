import { setTimeout as pause } from "node:timers/promises";
import type { Bench } from "./bench";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { expected, unread as unreadable } from "./payments-reads";
import { placed } from "./platform-operations-case-fixtures";
import { deadlinesValue, documents, keys, launchHours, limitsValue } from "./platform-operations-fixtures";
import { operator, paths } from "./platform-operations-reads";
import { ago, day } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Told = Line & Readonly<{ value: Line; history: readonly Line[] }>;

const kinds = ["limits", "deadlines"] as const;
type Kind = (typeof kinds)[number];

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "platform-operations").query(sql, [...values]);
};
/** Changes one document. The new values are `$2` and what follows it. */
const change = (bench: Bench, documentId: string, set: string, ...values: readonly unknown[]) =>
  everywhere(bench, `UPDATE platform_policy_documents SET ${set} WHERE document_id = $1`, [documentId, ...values]);
/** The TypeScript API reads a policy again only when what it knows of it is a second old. */
export const forgotten = () => pause(1_100);
const source = (answer: Answer) => {
  const { source: from, document_id } = answer.json<Line>();
  return [from, document_id];
};

/** Both policies as they were set, and each document of them with its revisions. */
export async function told(bench: Bench) {
  const { compare, at } = bench;
  const revisions = (answer: Answer) => answer.json<Told>().history.map(({ history_id }) => history_id);
  const { native: limits } = await compare.same("the rate limits in force", 200, at(paths.limits, operator));
  expected(bench, "the rate limits in force", limits, () => source(limits), ["policy", documents.limits]);
  expected(bench, "what the rate limits are", limits, () => limits.json<Told>().value, {
    incidentMultiplier: 1.5,
    surfaces: {
      "9": {},
      "10": { max: 1_000_000, disabled: true },
      "parity.twice": { max: 16, windowMs: 60_000, disabled: false },
    },
  });
  const history = ["9007199254740993", "100", "90", "81"];
  expected(bench, "how the rate limits came to be", limits, () => revisions(limits), history);
  const { native: deadlines } = await compare.same("the deadlines in force", 200, at(paths.deadlines, operator));
  expected(bench, "the deadlines in force", deadlines, () => source(deadlines), ["policy", documents.deadlines]);
  expected(bench, "what the deadlines are", deadlines, () => deadlines.json<Told>().value, {
    ...launchHours,
    "product-not-received": { sellerResponseHours: 72, supportReviewHours: 336 },
    "refund-status": { sellerResponseHours: null, supportReviewHours: 4 },
  });
  for (const kind of kinds)
    await compare.same(`${kind} by any query`, 200, at(`${paths[kind]}?at=2020-01-01&limit=ten`, operator));

  for (const [name, one] of Object.entries(documents))
    for (const kind of kinds) {
      const title = `the document ${name} of ${kind}`;
      const status = name.startsWith(kind) ? 200 : 404;
      const { native } = await compare.same(title, status, at(`${paths[kind]}/${one}`, operator));
      if (name === "limits" && status === 200) expected(bench, title, native, () => revisions(native), history);
    }
  for (const one of ["pol_nobody", `%20${documents.limits}`, documents.limits.toLowerCase(), keys.limits])
    for (const kind of kinds)
      await compare.same(`no document ${one} of ${kind}`, 404, at(`${paths[kind]}/${one}`, operator));
}

const flow = (name: string, hours: Line) => ({ ...deadlinesValue, [name]: hours });
const surface = (name: string, rule: unknown) => ({ surfaces: { [name]: rule } });
/** What a document may hold, and what each route then answers. */
const values = [
  ["a list", 400, [], []],
  ["a text", 400, "a", "a"],
  ["nothing", 400, null, null],
  [
    "too little",
    400,
    { incidentMultiplier: 0.09 },
    flow("product-damaged", { ...launchHours["product-damaged"], sellerResponseHours: 3 }),
  ],
  ["too much", 400, { incidentMultiplier: "10.01" }, flow("payment-problem", { supportReviewHours: 337 })],
  ["what is no number", 400, { incidentMultiplier: "x" }, flow("payment-problem", { supportReviewHours: "x" })],
  ["what has no name", 400, surface(" ", {}), { ...deadlinesValue, "refund-status": undefined }],
  ["what is no rule", 400, surface("a", 1), { ...deadlinesValue, "refund-status": [] }],
  ["another kind", 400, { surfaces: [] }, flow("refund-status", { sellerResponseHours: 8, supportReviewHours: 8 })],
  ["what is too few", 400, surface("a", { max: 0 }), flow("return-request", { supportReviewHours: 24 })],
  ["what is not whole", 400, surface(" b ", { windowMs: 1_000.5 }), flow("refund-status", { supportReviewHours: 4.5 })],
  [
    "what cannot be set",
    400,
    surface("'\u00e9\"", { disabled: "yes" }),
    flow("product-not-received", { ...launchHours["product-not-received"], postDeliveryOpenWindowDays: 31 }),
  ],
  [
    "what has no text",
    500,
    { incidentMultiplier: { toString: 1 } },
    flow("refund-status", { supportReviewHours: { toString: 1 } }),
  ],
  ["the least there can be", 200, {}, launchHours],
  [
    "no more than nothing",
    200,
    { incidentMultiplier: null, surfaces: null },
    flow("refund-status", { supportReviewHours: "0b100" }),
  ],
  ["rules that say nothing", 200, surface("a", { max: null, windowMs: null, disabled: null }), launchHours],
  ["as it was", 200, limitsValue, deadlinesValue],
] as const;

/** What is in force changes, and with it what each route tells. */
export async function inForce(bench: Bench) {
  const { compare, at } = bench;
  for (const [title, status, limits, deadlines] of values) {
    await change(bench, documents.limits, "value = $2", JSON.stringify(limits));
    await change(bench, documents.deadlines, "value = $2", JSON.stringify(deadlines));
    await forgotten();
    for (const kind of kinds) {
      const { native } = await compare.same(`${kind} of ${title}`, status, at(paths[kind], operator));
      if (status === 500)
        compare.note(
          title,
          native.json<{ error: Line }>().error.message === "Internal server error." ? null : "says why",
        );
      // A document is told as it is stored, whatever that is.
      await compare.same(`a document of ${kind}: ${title}`, 200, at(`${paths[kind]}/${documents[kind]}`, operator));
    }
    for (const path of [paths.flows, `${paths.cases}/${placed.quiet}`])
      await compare.same(`${path} with ${title}`, status, at(path, "owner"));
  }

  const held = async (title: string, kind: Kind, right: string | null) => {
    await forgotten();
    const { native } = await compare.same(title, 200, at(paths[kind], operator));
    expected(bench, title, native, () => source(native), [right === null ? "fallback" : "policy", right]);
  };
  const { limits: usual, limitsOff: other } = documents;
  // Of two that hold at one time the one that begins last does, then the one revised last, then the last by id.
  await change(bench, other, "status = 'active', value = '{}'");
  await held("the one that begins last", "limits", other);
  await change(bench, other, "effective_from = $2, updated_at = $3", ago(10 * day), ago(day));
  await held("the one that was revised last", "limits", other);
  await change(bench, other, "updated_at = $2", ago(5 * day));
  await held("the last by its id", "limits", other);
  await change(bench, other, "effective_until = $2", ago(1));
  await held("not one that has just ended", "limits", usual);
  const all = (status: string) =>
    everywhere(bench, "UPDATE platform_policy_documents SET status = $1 WHERE policy_key <> $2", [status, keys.other]);
  await all("inactive");
  for (const kind of kinds) await held(`what holds without a document: ${kind}`, kind, null);
  await all("active");
  await held("the policy again", "limits", usual);

  // Times nobody writes. The TypeScript API tells an infinite one as none.
  const { deadlines: one } = documents;
  const ask = at(`${paths.deadlines}/${one}`, operator);
  for (const time of ["infinity", "0099-06-01T00:00:00Z"]) {
    await change(bench, one, "created_at = $2", time);
    await unreadable(bench, `a document made at ${time}`, ask, 200);
  }
  await change(bench, one, "created_at = $2", "0100-06-01T00:00:00Z");
  await compare.same("a document made long ago", 200, ask);
  for (const kind of kinds)
    await unreadable(bench, `a document nobody can name: ${kind}`, at(`${paths[kind]}/pol%00`, operator), 500);
}

/** What an operator sets is read at either host. */
export async function set(bench: Bench) {
  const { compare, at } = bench;
  const window = {
    status: "active",
    effectiveFrom: "2030-01-01T00:00:00+02:00",
    effectiveUntil: "2031-01-01T00:00:00Z",
  };
  // No two of one policy may hold at one time.
  await everywhere(
    bench,
    "UPDATE platform_policy_documents SET effective_until = '2028-01-01' WHERE effective_until IS NULL",
  );
  // None of them has an event.
  await everywhere(bench, "UPDATE platform_policy_documents SET stream_version = 0");
  const rule = { max: 3, windowMs: 5_000, disabled: true };
  for (const [kind, body] of [
    ["limits", { ...window, incidentMultiplier: 2, surfaces: { "parity.one": rule } }],
    ["deadlines", { ...window, flows: launchHours }],
  ] as const) {
    const path = paths[kind];
    const made = await compare.same(`${kind}: one more`, 201, at(path, operator, { method: "POST", body }));
    const one = (side: Side) => `${path}/${String(made[side].json<Line>().id)}`;
    const read = async (when: string, revisions: number) => {
      await bench.sync();
      const { native } = await compare.same(`${kind}: one ${when}`, 200, (side) => at(one(side), operator));
      expected(bench, `${kind}: one ${when}`, native, () => native.json<Told>().history.length, revisions);
    };
    await read("that was made", 1);
    const now = { method: "PUT", body: { ...body, effectiveFrom: "2029-01-01T00:00:00Z" } };
    await compare.same(`${kind}: one is changed`, 200, (side) => at(one(side), operator, now));
    await read("that was changed", 2);
    const again = { method: "PUT", body: { ...body, effectiveFrom: "2028-06-01T00:00:00Z", status: "inactive" } };
    await compare.same(`${kind}: one is taken back`, 200, (side) => at(one(side), operator, again));
    await read("that was taken back", 3);
    await forgotten();
    await compare.same(`${kind}: what is in force after all that`, 200, at(path, operator));
  }
}
