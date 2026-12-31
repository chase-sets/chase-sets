import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName, type Needs } from "./callers";
import type { Answer, Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { expected, unread } from "./payments-reads";
import { align, crowd, dies, gaps, leaves, stored } from "./platform-operations-feedback";
import { operator, paths, type Line } from "./platform-operations-reads";
import { last } from "./platform-operations-reports";
import { ago, day, hour, minute } from "./times";
import { deaths, times } from "./writes";

const context = "platform-operations";
const table = "platform_operations_public_doc_review_queue_pages";
const kind = "platform-operations.public-doc-article-review.confirmed";
const fees = "commercial-terms.marketplace-sales-fee-schedule";

/** How many revisions were made here. Each has an id of its own. */
let made = 0;
const revision = () => id("evt", 7_000 + (made += 1));

/** A help page to look at again on both sides, since a policy it cites changed. */
async function waiting({ databases }: Bench, article: string, change: Line = {}) {
  const row = {
    locale: "en",
    article_slug: article,
    article_title: `About ${article}`,
    article_href: `/${article}`,
    policy_key: fees,
    policy_document_id: id("pol", 700),
    policy_revision_event_id: revision(),
    status: "needs-review",
    flagged_at: ago(hour),
    updated_at: ago(hour),
    ...change,
  };
  for (const side of sides) await insert(databases.on(side, context), table, row);
}

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[]) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

const page = (article: string, policy = fees, locale = "en") =>
  `${paths.docs}/${[locale, article, policy].map(encodeURIComponent).join("/")}/confirm`;
const confirm = ({ at }: Bench, path: string, body?: unknown, caller: CallerName = operator) =>
  at(path, caller, { method: "POST", ...(body === undefined ? {} : { body }) });
const items = (answer: Answer) => answer.json<{ items: Line[] }>().items;

/** The oldest first, and none that somebody looked at. */
export async function pending(bench: Bench) {
  const { compare, at } = bench;
  const list = at(paths.docs, operator);
  const { native: none } = await compare.same("no help page to look at", 200, list);
  expected(bench, "no help page to look at", none, () => items(none), []);

  const same = ago(3 * day - minute);
  await waiting(bench, "b-page", { flagged_at: same });
  await waiting(bench, "a-page", { flagged_at: same, policy_key: "settlement.payout-fee" });
  await waiting(bench, "a-page", { flagged_at: same });
  await waiting(bench, "a-page", {
    flagged_at: ago(40 * day + hour),
    locale: "es",
    article_title: 'Cómo "cobramos" 🐉',
  });
  await waiting(bench, "a-day-old", { flagged_at: ago(day + minute) });
  await waiting(bench, "of-today", { flagged_at: ago(day - hour) });
  await waiting(bench, "of-tomorrow", { flagged_at: ago(-day) });
  await waiting(bench, "of-no-time", { flagged_at: "infinity" });
  await waiting(bench, "looked-at", {
    status: "confirmed",
    reviewed_at: ago(minute),
    reviewed_by_user_id: id("usr", 9),
  });
  const { native } = await compare.same("the help pages to look at", 200, list);
  expected(
    bench,
    "the help pages to look at",
    native,
    () => items(native).map((item) => [item.articleSlug, item.ageDays]),
    [
      ["a-page", 40],
      ["a-page", 2],
      ["a-page", 2],
      ["b-page", 2],
      ["a-day-old", 1],
      ["of-today", 0],
      ["of-tomorrow", 0],
      ["of-no-time", null],
    ],
  );
  await compare.same("the help pages by any query", 200, at(`${paths.docs}?limit=ten`, operator));

  const flagged = `UPDATE ${table} SET flagged_at = $1 WHERE article_slug = 'of-no-time'`;
  await everywhere(bench, flagged, ["0099-06-01T00:00:00Z"]);
  await unread(bench, "a help page from long ago", list, 200);
  await everywhere(bench, flagged, ["1000-06-01T00:00:00Z"]);
  await compare.same("a help page from less long ago", 200, list);
}

/** Who may read of them, and who may say that one was looked at. The TypeScript refuses without a body. */
export async function callers(bench: Bench) {
  const { compare, fixture, at } = bench;
  for (const [method, path, needs, status] of [
    ["GET", paths.docs, "platform-policy.view", 200],
    ["HEAD", paths.docs, "platform-policy.view", 200],
    ["POST", page("nothing"), "platform-policy.manage", 404],
  ] as const satisfies readonly (readonly [string, string, Needs, number])[])
    for (const [name, caller] of Object.entries(fixture.callers)) {
      const title = `${method} ${path} by ${name}`;
      const ask = at(path, name as CallerName, { method });
      const refused = refusal(caller, needs);
      if (refused === null) {
        await compare.same(title, status, ask);
        continue;
      }
      const typescript = await compare.alone(title, "typescript", ask, "front", refused);
      compare.note(title, typescript.text === "" ? null : `typescript says ${typescript.text}`);
      const native = await compare.alone(title, "native", ask, "front", refused);
      const code = refused === 401 ? "authentication_required" : "authorization_forbidden";
      const said = method === "HEAD" ? "" : native.json<{ error: Line }>().error.code;
      compare.note(title, said === (method === "HEAD" ? "" : code) ? null : `native says ${native.text}`);
    }
}

/** One host confirms, and the other answers for it before and after the page has it. */
export async function confirmed(bench: Bench) {
  const { compare, at } = bench;
  const list = at(paths.docs, operator);
  for (const [n, body] of [undefined, "", "{", "null", { policyRevisionEventId: "evt_other" }].entries()) {
    const [here, there]: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
    const article = `page-${n}`;
    await waiting(bench, article);
    await waiting(bench, article, { policy_key: "settlement.payout-fee" });
    const before = await stored(bench);
    const done = await compare.same(`${article}, ${here}`, 200, confirm(bench, page(article), body), { door: here });
    expected(bench, article, done.native, () => done.native.json<Line>(), { confirmed: true });
    compare.note(article, (await stored(bench)) === before + 1 ? null : "is not stored once");
    // Its row does not know yet, so it is confirmed once more.
    await compare.same(`${article} again, ${there}`, 200, confirm(bench, page(article), body), { door: there });
    compare.note(`${article} again`, (await stored(bench)) === before + 2 ? null : "is not stored once more");
    const read = after(bench, paths.docs, { [context]: await last(bench) }, operator);
    if (n < 2) await compare.same(`the help pages before they know of ${article}`, 503, read);
    await bench.sync();
    const { native } = await compare.same(`the help pages after ${article}`, 200, read);
    const left = () => items(native).filter(({ articleSlug }) => articleSlug === article);
    expected(bench, `what is left of ${article}`, native, () => left().map((item) => item.policyKey), [
      "settlement.payout-fee",
    ]);
    for (const door of [there, here])
      await compare.same(`${article} once it was looked at, ${door}`, 404, confirm(bench, page(article)), { door });
    compare.note(`${article} once it was looked at`, (await stored(bench)) === before + 2 ? null : "is stored");
  }

  // The policy changed again while somebody looked at what it was before.
  await waiting(bench, "changed-twice");
  await compare.same("a page whose policy changes again", 200, confirm(bench, page("changed-twice")));
  await everywhere(bench, `UPDATE ${table} SET policy_revision_event_id = $1 WHERE article_slug = 'changed-twice'`, [
    revision(),
  ]);
  await bench.sync();
  const { native } = await compare.same("the help pages after that", 200, list);
  const waits = () => items(native).some(({ articleSlug }) => articleSlug === "changed-twice");
  expected(bench, "a page whose policy changed again", native, waits, true);

  const odd = "página 1 %";
  await waiting(bench, odd);
  await compare.same("a page with an odd name", 200, confirm(bench, page(odd)));
  await bench.sync();
  const before = await stored(bench);
  for (const [name, path] of [
    ["a page nobody knows", page("nothing")],
    ["a page in another language", page("changed-twice", fees, "es")],
    ["a page of another policy", page("changed-twice", "settlement.payout-fee")],
    ["a page in other letters", page("Changed-Twice")],
    ["a page somebody looked at long ago", page("looked-at")],
  ] as const)
    await compare.same(name, 404, confirm(bench, path));
  await unread(bench, "a page with a zero", confirm(bench, page("a\u0000")), 500);
  compare.note("what is not there", (await stored(bench)) === before ? null : "was stored");
}

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** Somebody else confirms at the same moment. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  await waiting(bench, "held-up");
  const payload = {
    locale: "en",
    articleSlug: "held-up",
    policyKey: fees,
    policyRevisionEventId: revision(),
    operatorUserId: id("usr", 9),
    confirmedAt: new Date().toISOString(),
  };
  const another = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: `platform-operations.public-doc-review-en-held-up-${fees}`,
        expectedVersion: "no_stream",
        context: audit,
        events: [{ eventType: kind, payload }],
      },
    ]);
  await held.blocking(
    bench,
    another,
    async (release) => {
      const answer = compare.same("a page behind another who looked at it", 200, confirm(bench, page("held-up")));
      await held.waiting(bench, context);
      await release();
      await answer;
    },
    context,
  );
  await align(bench);
  await bench.sync();
}

/** The host dies before or while it is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const kinds = deaths(kind);
  for (const [n, death] of kinds.entries()) {
    await waiting(bench, `death-${n}`);
    const before = await stored(bench);
    await dies(bench, death, confirm(bench, page(`death-${n}`)), 500);
    const more = (await stored(bench)) - before;
    bench.compare.note(
      `a page after a death at ${death[0]}`,
      more === (death[2] ? 1 : 0) ? null : `has ${more} events`,
    );
  }
  await waiting(bench, "left");
  await leaves(bench, kinds[0][1], confirm(bench, page("left")), 1);
  await bench.sync();
}

/** Many at once, half of them at either host. Each is stored, as none is refused before the page has the first. */
export async function races(bench: Bench) {
  await waiting(bench, "crowded");
  const one = confirm(bench, page("crowded"));
  await crowd(
    bench,
    "one page many times",
    [200],
    times(() => one),
    (done) => done,
  );
  await gaps(bench);
  await bench.sync();
}
