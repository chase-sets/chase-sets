import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { sides } from "./databases";
import { events } from "./identity-attempts";
import { expected } from "./payments-reads";
import type { Row } from "./public-presence-fixtures";
import { elsewhere } from "./public-presence-reads";
import { everywhere, own } from "./public-presence-stored";
import { ago, day } from "./times";

const path = "/waitlist/emails";
const choices = "public_presence_waitlist_email_choices";
/** The emails' projection gives every other address a key of its own, which differs on each side. */
const mine = "email LIKE 'mail-%'";
const key = (digit: string) => `${digit}0f3`.repeat(16);
/** Each address's emails were queued for another public origin. */
const link = (digit: string) => `https://${digit}.example.test/unsubscribe?key=${key(digit)}`;
const say = ({ at }: Bench, body: unknown) => elsewhere(at(path, "nobody", { method: "POST", body }));

/** A delivery with the link of an address, as the emails' projection queues it. */
const delivery = (name: string, digit: string, status: string): Row => ({
  delivery_id: `waitlist-email:${name}`,
  idempotency_key: `waitlist-email:${name}`,
  channel: "email",
  message_type: "public-presence.waitlist-nurture.welcome",
  criticality: "operational",
  correlation_id: name,
  message_json: "{}",
  channel_json: JSON.stringify({ channel: "email", templateData: { unsubscribeLink: link(digit) } }),
  source_event_id: `evt_${name}`,
  source_global_position: 1,
  source_occurred_at: ago(day),
  projection_name: "public-presence-waitlist-transactional-email-projection",
  status,
  attempt_count: 0,
  max_attempts: 5,
  next_attempt_at: ago(-day),
  created_at: ago(day),
  updated_at: ago(day),
});

/** An address stops the waitlist's emails by its link, and asks for them again. */
export async function emails(bench: Bench) {
  const { compare, databases } = bench;
  for (const side of sides) {
    const db = databases.on(side, own);
    for (const digit of ["a", "b"])
      await insert(db, choices, { email: `mail-${digit}@example.test`, link_key: key(digit), created_at: ago(day) });
    for (const [name, digit, status] of [
      ["waits", "a", "pending"],
      ["leaves", "a", "sending"],
      ["left", "a", "sent"],
      ["others", "b", "pending"],
    ] as const)
      await insert(db, "notification_outbox", delivery(name, digit, status));
  }
  const before = await events(bench, "native", own);
  for (const [name, body] of [
    ["nothing", ""],
    ["no JSON", "{"],
    ["a list", []],
    ["no key", { wanted: false }],
    ["no wish", { key: key("a") }],
    ["a wish that is a word", { key: key("a"), wanted: "false" }],
    ["a key that is a number", { key: 1, wanted: false }],
  ] as const)
    await compare.same(`a choice of ${name}`, 400, say(bench, body));
  // A key nobody has is refused like a text that is no key.
  for (const [name, unknown] of [
    ["nobody has", key("c")],
    ["that is none", "a"],
    ["in capitals", key("A")],
    ["of nothing", ""],
  ] as const) {
    const { native } = await compare.same(`a key ${name}`, 404, say(bench, { key: unknown, wanted: false }));
    expected(bench, `a key ${name}`, native, () => native.json(), {
      error: { code: "not_found", message: "This unsubscribe link does not work." },
    });
  }
  const said = async () => (await events(bench, "native", own)) - before;
  compare.note("choices of nobody", (await said()) === 0 ? null : "were stored");

  const held = async (when: string) => {
    const on = (side: (typeof sides)[number]) => databases.on(side, own);
    await compare.rows(
      `choices ${when}`,
      on,
      `SELECT to_jsonb(row)::text AS row FROM ${choices} row WHERE ${mine} ORDER BY email`,
    );
    await compare.rows(
      `deliveries ${when}`,
      on,
      `SELECT (to_jsonb(row) - 'outbox_id')::text AS row FROM notification_outbox row
        WHERE delivery_id LIKE 'waitlist-email:%' ORDER BY delivery_id`,
    );
    const { rows } = await on("native").query<{ status: string }>(
      `SELECT status FROM notification_outbox WHERE delivery_id LIKE 'waitlist-email:%' ORDER BY delivery_id`,
    );
    return rows.map(({ status }) => status).join();
  };
  // The same answer again, from either host, says nothing new.
  for (const [wanted, door, count] of [
    [true, "front", 0],
    [false, "front", 1],
    [false, "back", 1],
    [true, "back", 2],
    [true, "front", 2],
    [false, "back", 3],
  ] as const) {
    const name = `${wanted ? "on" : "off"} after ${count}, ${door}`;
    const { native } = await compare.same(name, 200, say(bench, { key: key("a"), wanted }), { door });
    expected(bench, name, native, () => native.json(), { status: wanted ? "on" : "off" });
    compare.note(name, (await said()) === count ? null : `stored ${await said()}`);
    // In the order of their names: leaves, left, others, waits.
    const now = await held(name);
    const wantedNow = count === 0 ? "sending,sent,pending,pending" : "failed,sent,pending,failed";
    compare.note(name, now === wantedNow ? null : `left ${now}`);
  }
  await everyCaller(bench, "nothing", [["POST", path, 404, { body: { key: key("c"), wanted: false } }]]);

  // A request cut off between its writes has stored nothing of it, whether it stops them or asks for them again.
  const cut = async (table: string, when: string, work: () => Promise<void>) => {
    await everywhere(
      bench,
      `CREATE FUNCTION cut_off() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''cut off''; END'`,
    );
    await everywhere(
      bench,
      `CREATE TRIGGER cut_off BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION cut_off()`,
    );
    await work();
    await everywhere(bench, "DROP FUNCTION cut_off() CASCADE");
  };
  const untouched = async (name: string, wanted: boolean) => {
    const [stored, left] = [await said(), await held(`before ${name}`)];
    for (const door of ["front", "back"] as const)
      await compare.same(name, 500, say(bench, { key: key("a"), wanted }), { door });
    compare.note(name, (await said()) === stored ? null : "stored an event");
    compare.note(name, (await held(name)) === left ? null : "ended an email");
    const rows = await databases
      .on("native", own)
      .query<{
        stopped: boolean;
      }>(`SELECT stopped_at IS NOT NULL AS stopped FROM ${choices} WHERE link_key = $1`, [key("a")]);
    compare.note(name, rows.rows[0]?.stopped === wanted ? null : "changed the choice");
  };
  const ofA = `OLD.link_key = '${key("a")}'`;
  await cut(choices, ofA, () => untouched("on, cut off after its event", true));
  await compare.same("on, whole", 200, say(bench, { key: key("a"), wanted: true }));
  await everywhere(
    bench,
    "UPDATE notification_outbox SET status = 'pending' WHERE delivery_id = 'waitlist-email:waits'",
  );
  await cut(choices, ofA, () => untouched("off, cut off after its event", false));
  await cut("notification_outbox", "OLD.delivery_id = 'waitlist-email:waits'", () =>
    untouched("off, cut off before its emails end", false),
  );
  await compare.same("off, whole", 200, say(bench, { key: key("a"), wanted: false }));
  compare.note("off, whole", (await said()) === 5 ? null : `stored ${await said()}`);
  await held("once nothing was cut off");

  // The events decide should the row ever be behind them.
  await everywhere(bench, `UPDATE ${choices} SET stopped_at = NULL, choice_version = 4 WHERE link_key = $1`, [
    key("a"),
  ]);
  await compare.same("off again", 200, say(bench, { key: key("a"), wanted: false }));
  compare.note("off again", (await said()) === 5 ? null : "was stored twice");
  await held("once a row has caught up");

  const headers = { "x-forwarded-for": "2001:db8:7a14::1" };
  const often = () => bench.at(path, "nobody", { method: "POST", body: { key: key("c"), wanted: false }, headers });
  for (let asked = 0; asked < 300; asked += 1) await compare.same("a choice of many", 404, often());
  await compare.same("a choice too many", 429, often());
  compare.note("the logs", bench.hosts.logs().includes(key("a")) ? "hold a key" : null);

  await everywhere(bench, "DELETE FROM notification_outbox WHERE delivery_id LIKE 'waitlist-email:%'");
  await everywhere(bench, `DELETE FROM ${choices} WHERE ${mine}`);
}
