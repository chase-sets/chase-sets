import { everyCaller, type Bench } from "./bench";
import { operator } from "./public-presence-reads";

const path = "/analytics/waitlist";
/** A label that no page sends. */
const variant = "visited.by-a_test";
const visit = {
  event: "cta_clicked",
  section: "hero",
  target: " waitlist_form\n",
  field: null,
  role: "sell",
  interest: "low-sales-fees",
  variant,
  page_path: "/?utm_source=launch&utm_campaign=beta%20one",
  utm_source: "launch",
  utm_medium: "Social + mail",
  utm_campaign: "founder wave",
  checked: false,
};
/** Longer than any part may be. */
const long = "a".repeat(161);

const taken: readonly (readonly [name: string, body: unknown])[] = [
  ["with all of it", visit],
  ["with the event alone", { event: "landing_page_view" }],
  ["with labels that no page sends", { event: "cta_clicked", section: "Hero", target: "none", status: "a" }],
  ["with spaces around the event", { event: "\u00a0section_viewed " }],
  ["with parts that are null", { event: "disclosure_opened", section: null, page_path: null, utm_source: null }],
  ["with parts nobody asks for", { event: "policy_link_clicked", email: "a@b.c", more: [{}] }],
  ["with a word for what is checked", { event: "waitlist_marketing_consent_checked", checked: "true" }],
  ["with labels as long as they may be", { event: "cta_clicked", section: long.slice(0, 80) }],
  ["with a source as long as it may be", { event: "cta_clicked", utm_medium: long.slice(0, 120) }],
  ["with a path as long as it may be", { event: "cta_clicked", page_path: `/${long.slice(0, 159)}` }],
  ["said twice, the last one good", '{ "event": "none", "event": "cta_clicked" }'],
  ["after a byte order mark", `\ufeff${JSON.stringify(visit)}`],
];

const refused: readonly (readonly [name: string, body: unknown])[] = [
  ["without a body", ""],
  ["that is no JSON", "{"],
  ["that is null", "null"],
  ["that is a list", [visit]],
  ["that is a text", '"cta_clicked"'],
  ["without an event", { ...visit, event: undefined }],
  ["whose event is null", { event: null }],
  ["whose event is a number", { event: 1 }],
  ["whose event is empty", { event: " " }],
  ["whose event nobody knows", { event: "email_submitted" }],
  ["whose event is in capitals", { event: "CTA_CLICKED" }],
  ...["section", "target", "field", "role", "interest", "variant", "status"].flatMap((label) =>
    ["", "a b", "a@b.c", "a/b", "\u00e9", long.slice(0, 81), 1, true, {}, []].map(
      (told) => [`whose ${label} is ${JSON.stringify(told)}`, { event: "cta_clicked", [label]: told }] as const,
    ),
  ),
  ...["utm_source", "utm_medium", "utm_campaign"].flatMap((source) =>
    ["", "-a", "a@b.c", "a/b", "a\tb", long.slice(0, 121), 1, false, {}, []].map(
      (told) => [`whose ${source} is ${JSON.stringify(told)}`, { event: "cta_clicked", [source]: told }] as const,
    ),
  ),
  ...["", "a", "https://a.test/", "/a b", "/#a", "/?email=a@b.c", `/${long}`, 1, true, {}, []].map(
    (told) => [`whose page is ${JSON.stringify(told)}`, { event: "cta_clicked", page_path: told }] as const,
  ),
];

/** What a visitor did is taken or refused as a whole, and is neither stored nor told to anybody. */
export async function visits(bench: Bench) {
  const { compare, at, hosts } = bench;
  const say = (body: unknown) => at(path, "nobody", { method: "POST", body });
  for (const [name, body] of taken) await compare.same(`a visit ${name}`, 204, say(body));
  for (const [name, body] of refused) await compare.same(`a visit ${name}`, 400, say(body));
  await everyCaller(bench, "nothing", [
    ["POST", path, 204, { body: { event: "section_viewed" } }],
    ["POST", path, 400],
  ]);
  for (const method of ["GET", "PUT", "DELETE"])
    await compare.same(`a visit by ${method}`, 405, at(path, operator, { method }), { relayed: true });

  // One that is refused counts too, and one that is told too often is not read.
  const headers = { "x-forwarded-for": "2001:db8:7a13::1" };
  const often = (body: unknown) => at(path, "nobody", { method: "POST", body, headers });
  for (let told = 0; told < 300; told += 1) {
    const isWhole = told % 2 === 0;
    await compare.same("a visit of many", isWhole ? 204 : 400, often(isWhole ? visit : "{"));
  }
  for (const body of [visit, "{", ""]) await compare.same("a visit too many", 429, often(body));
  await compare.same("a visit from another address", 204, say(visit));

  // A host that ends has sent all it counted.
  await bench.restart();
  for (const word of ["public_presence.waitlist.analytics_event", "founder wave"])
    compare.note("the logs", hosts.logs().includes(word) ? null : `do not hold ${word}`);
  for (const word of ["chase_sets_public_presence_waitlist_events_total", "waitlist_form", "other"])
    compare.note("what was counted", hosts.exported().includes(word) ? null : `does not hold ${word}`);
  compare.note("a label no page sends", (hosts.logs() + hosts.exported()).includes(variant) ? "is told" : null);
}
