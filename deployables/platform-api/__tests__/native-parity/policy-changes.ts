import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName, type Needs } from "./callers";
import type { Answer, Ask, AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { after, applied, type Subscribed } from "./freshness";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { deaths, times, writesIn } from "./writes";

type Line = Readonly<Record<string, unknown>>;
type Data = Readonly<Record<string, JsonValue>>;
type Door = "front" | "back";
type Made = Readonly<{ id: string; version: number }>;
/** What is given in place of a part of something good, and what is said of it. */
export type Wrong = readonly (readonly [Line, string])[];

export type Kind = Readonly<{
  name: string;
  path: string;
  /** The key of the policy. */
  key: string;
  /** What sets it. */
  needs: Needs;
  /** A document of it that is in force, and of which no host has a history. */
  document: string;
  /** The part of a body that is looked at first. */
  first: string;
  /** What makes a good body, and what is then stored. */
  body: Line;
  value: JsonValue;
  /** What is said of a body with nothing in it, where that is no policy. */
  nothing: string | null;
  wrong: Wrong;
  /** Bodies whose values are stored in some way of their own. */
  values: readonly Line[];
}>;

/** A window of its own for each case, so that no two of them meet. */
export const during = (year: number) => ({
  status: "active",
  effectiveFrom: `${year}-01-01T00:00:00Z`,
  effectiveUntil: `${year + 1}-01-01T00:00:00Z`,
});
const good = ({ body }: Kind, year: number): Line => ({ ...body, ...during(year) });

export const unmade = "Policy document must be created before it can be revised.";
const moved = "This policy was changed a moment ago. Look at it again, then repeat your change.";
const covered = (one: string, { key }: Kind) =>
  `Active policy document ${one} already covers policy '${key}' for that effective window.`;
/** Times something cannot begin or end at. */
const windows: Wrong = [
  [{ effectiveFrom: "" }, "Policy effective-from must be an ISO timestamp."],
  [{ effectiveFrom: "soon" }, "Policy effective-from must be an ISO timestamp."],
  [{ effectiveUntil: "later" }, "Policy effective-until must be an ISO timestamp."],
  [{ effectiveUntil: "2040-01-01T00:00:00Z" }, "Policy effective-until must be after effective-from."],
  [{ effectiveUntil: "2040-01-01T01:00:00+01:00" }, "Policy effective-until must be after effective-from."],
];

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
const created = "platform-policy.document.created";
const revised = "platform-policy.document.revised";
type Told = Readonly<{ eventType: string; payload: Data }>;

/**
 * How the policy documents of a context are made and changed, whichever host does it. A read of the context waits
 * for `others` too: projections of its own events that this spec does not run.
 */
export function policyChanges(
  context: PlatformApiContextName,
  operator: CallerName,
  kinds: readonly Kind[],
  others: readonly Subscribed[] = [],
) {
  const { align, stored, dies, leaves, crowd, gaps } = writesIn(context);
  const post = ({ at }: Bench, { path }: Kind, body: unknown) => at(path, operator, { method: "POST", body });
  const put = ({ at }: Bench, { path }: Kind, one: string, body: unknown) =>
    at(`${path}/${one}`, operator, { method: "PUT", body });
  const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, context).query(sql, [...values]);
  };

  /** Looks at what the native side says of a refusal, beside whether both say the same. */
  async function refused(bench: Bench, name: string, ask: AskOf, message: string, door: Door = "front") {
    const { native } = await bench.compare.same(name, 400, ask, { door });
    says(bench, name, native, message);
  }
  function says({ compare }: Bench, name: string, answer: Answer, message: string) {
    const { error } = answer.json<{ error?: Line }>();
    compare.note(name, error?.message === message ? null : `is refused with ${String(error?.message)}`);
  }

  /**
   * Of what is in force only the documents the others are read against, from now until 2028. Every document is shown
   * as its history has it, for one that is not holds up whatever is put in force.
   */
  async function settled(bench: Bench) {
    const keys = kinds.map(({ key }) => key);
    const documents = kinds.map(({ document }) => document);
    await everywhere(
      bench,
      "UPDATE platform_policy_documents SET status = 'inactive' WHERE policy_key = ANY($1) AND document_id <> ALL($2)",
      [keys, documents],
    );
    await everywhere(
      bench,
      "UPDATE platform_policy_documents SET status = 'active', effective_until = '2028-01-01' WHERE document_id = ANY($1)",
      [documents],
    );
    await everywhere(
      bench,
      `UPDATE platform_policy_documents SET stream_version = COALESCE((SELECT current_version FROM event_store_streams
          WHERE stream_id = 'platform-policy.document-' || document_id), 0) WHERE policy_key = ANY($1)`,
      [keys],
    );
  }

  /** What cannot be set stores nothing, and says why in the same words. */
  async function refusals(bench: Bench) {
    const { compare } = bench;
    await settled(bench);
    const before = await stored(bench);
    for (const kind of kinds) {
      const { document } = kind;
      for (const [what, ask] of [
        ["made", (body: unknown) => post(bench, kind, body)],
        ["changed", (body: unknown) => put(bench, kind, document, body)],
      ] as const) {
        const name = `${kind.name} ${what}`;
        for (const body of ["", "{", '{"status":}']) await compare.same(`${name} of ${body}`, 500, ask(body));
        const ofNull = `Cannot read properties of null (reading '${kind.first}')`;
        await refused(bench, `${name} of null`, ask("null"), ofNull);
        for (const [part, message] of [...kind.wrong, ...windows]) {
          const body = { ...good(kind, 2_040), ...part };
          await refused(bench, `${name} with ${JSON.stringify(part)}`, ask(body), message);
        }
        // What says nothing is in force from now on, where it is a policy at all.
        for (const body of ["[]", '"x"', "7", "{}"]) {
          const message = kind.nothing ?? (what === "made" ? covered(document, kind) : unmade);
          await refused(bench, `${name} of ${body}`, ask(body), message);
        }
      }
      // Nothing is known of this one but its row.
      await refused(bench, `${kind.name} without a history`, put(bench, kind, document, good(kind, 2_040)), unmade);
      for (const none of ["none", "%F0%9F%90%89", `%20${document}`, document.toLowerCase()])
        await refused(bench, `${kind.name}: no such one as ${none}`, put(bench, kind, none, good(kind, 2_040)), unmade);
      // What is in the way is said first.
      const now = { ...kind.body, status: "Inactive" };
      await refused(
        bench,
        `${kind.name}: no such one from now on`,
        put(bench, kind, "none", now),
        covered(document, kind),
      );
      // The native host leaves a path with a zero to the TypeScript API.
      const zero = put(bench, kind, "pol%00", good(kind, 2_040));
      await compare.same(`${kind.name}: a zero`, 400, zero, { relayed: true });
      await refused(bench, `${kind.name}: one more from now on`, post(bench, kind, now), covered(document, kind));
    }
    compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
  }

  /** Who may set each of them. The body is one nobody may store. */
  async function writers(bench: Bench) {
    for (const { needs, path, body, wrong } of kinds) {
      const own = { needs, body: { ...body, ...wrong[0]![0] } };
      await everyCaller(bench, needs, [
        ["POST", path, 400, own],
        ["PUT", `${path}/pol_nobody`, 400, own],
      ]);
    }
  }

  /** One host sets, changes and ends what the other did, before and after the page has it. */
  async function across(bench: Bench) {
    const { compare, at, databases } = bench;
    for (const kind of kinds) {
      const { name: which, path } = kind;
      const body = good(kind, 2_050);
      const made = await compare.same(`${which}: made in front`, 201, post(bench, kind, body));
      const own = (side: Side) => made[side].json<Made>().id;
      const change =
        (given: unknown): AskOf =>
        (side) =>
          put(bench, kind, own(side), given);
      const version = async (name: string, ask: AskOf, right: number, door: Door = "front") => {
        const { native } = await compare.same(`${which}: ${name}`, 200, ask, { door });
        expected(bench, name, native, () => native.json<Made>().version, right);
      };
      const ended = { ...body, status: "inactive", effectiveUntil: " " };
      // Its history has it already, and the page does not.
      await version("changed behind", change(body), 2, "back");
      await version("changed in front", change(body), 3);
      await bench.sync();
      for (const door of ["front", "back"] as const) {
        const again = await compare.same(`${which}: made again, ${door}`, 400, post(bench, kind, body), { door });
        says(bench, `${which}: made again, ${door}`, again.native, covered(own("native"), kind));
        const first = { ...body, effectiveUntil: null, effectiveFrom: "2049-12-31T23:59:59.999Z" };
        await compare.same(`${which}: one without an end, ${door}`, 400, post(bench, kind, first), { door });
        await version(`its own window, ${door}`, change(body), door === "front" ? 4 : 5, door);
      }
      // One is put in force only beside what the page shows as it is.
      for (const door of ["front", "back"] as const) {
        const name = `${which}: made while its page is behind, ${door}`;
        await refused(bench, name, post(bench, kind, good(kind, 2_051)), moved, door);
      }
      await align(bench);
      await bench.sync();
      // Two that only touch do not meet, and one that is not in force meets nothing.
      await compare.same(`${which}: the year after`, 201, post(bench, kind, good(kind, 2_051)));
      await compare.same(`${which}: one that is not in force`, 201, post(bench, kind, ended));
      await version("ended behind", change(ended), 6, "back");
      await compare.same(`${which}: made in its place too early`, 400, post(bench, kind, body));
      await bench.sync();
      const next = await compare.same(`${which}: made in its place`, 201, post(bench, kind, body), { door: "back" });
      await bench.sync();
      const begun = await compare.same(`${which}: begun again beside it`, 400, change(body));
      says(bench, `${which}: begun again beside it`, begun.native, covered(next.native.json<Made>().id, kind));
      const over: AskOf = (side) => put(bench, kind, next[side].json<Made>().id, ended);
      await version("the other one ended", over, 2);
      await bench.sync();
      await version("begun again", change(body), 7);

      // Whoever reads what was just changed waits for it.
      const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
      const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
      const read = (side: Side) => after(bench, `${path}/${own(side)}`, { [context]: position }, operator);
      await applied(bench, context, context, position, others);
      await compare.same(`${which}: read before its page`, 503, read);
      await bench.sync();
      const { native } = await compare.same(`${which}: at last`, 200, read);
      const told = native.json<Line & { history: readonly Line[] }>();
      expected(bench, `${which}: at last`, native, () => [told.status, told.history.length], ["active", 7]);

      for (const [n, value] of kind.values.entries()) {
        const [here, there]: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
        const name = `${which}: value ${n}`;
        const full = { ...value, ...during(2_060 + n) };
        const one = await compare.same(name, 201, post(bench, kind, full), { door: here });
        const again: AskOf = (side) => put(bench, kind, one[side].json<Made>().id, { ...full, status: "inactive" });
        await compare.same(`${name} again`, 200, again, { door: there });
        await bench.sync();
        const page = (side: Side) => at(`${path}/${one[side].json<Made>().id}`, operator);
        await compare.same(`the page of ${name}`, 200, page);
      }
      // From now on, where nothing says from when.
      const now = { ...kind.body, status: "inactive", effectiveFrom: 2_026, effectiveUntil: 5 };
      await compare.same(`${which}: from now on`, 201, post(bench, kind, now));
    }
  }

  /** As much as one event may hold, which `much` fills with twice as many bytes as it is given. */
  async function most(bench: Bench, kind: Kind, much: (length: number) => Line) {
    const { compare } = bench;
    await align(bench);
    const before = await stored(bench);
    const ask = (length: number) => post(bench, kind, much(length));
    const { native } = await compare.same("more than an event may hold", 400, ask(33_000));
    const bytes = Number(/is (\d+) bytes/u.exec(native.text)?.[1]);
    const least = 33_000 - Math.ceil((bytes - 65_536) / 2);
    await compare.same("a little more than an event may hold", 400, ask(least + 1));
    compare.note("what cannot be stored", (await stored(bench)) === before ? null : "was stored");
    await compare.same("as much as an event may hold", 201, ask(least));
    await bench.sync();
  }

  /** Stores events of one document on both sides. */
  async function tell({ databases }: Bench, one: string, events: readonly Told[], expectedVersion = 0) {
    for (const side of sides)
      await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
        streamId: `platform-policy.document-${one}`,
        expectedVersion: expectedVersion || "no_stream",
        context: audit,
        events: [...events],
      });
  }
  const own = ({ key, value }: Kind, one: string, year: number, change: Data = {}): Data => ({
    documentId: one,
    policyKey: key,
    ...(during(year) as Data),
    value,
    actorUserId: id("usr", 9),
    ...change,
  });
  /** How many were made here. Each has an id of its own, the same on both sides, and a year. */
  let made = 100;
  async function begun(bench: Bench, kind: Kind, status = "active") {
    const one = id("pol", (made += 1));
    const year = 2_000 + made;
    const payload = { ...own(kind, one, year, { status }), contextName: context, schemaSummary: "{ more }" };
    await tell(bench, one, [{ eventType: "platform-policy.document.created", payload }]);
    await bench.sync();
    return { one, body: good(kind, year), year };
  }

  /** A document is changed by the route of its own policy, and one with a history nobody writes by none. */
  async function histories(bench: Bench) {
    const { compare } = bench;
    for (const [n, kind] of kinds.entries()) {
      const other = kinds[(n + 1) % kinds.length]!;
      const { one, year, body } = await begun(bench, kind);
      const before = await stored(bench);
      const name = `${kind.name} by the route of the ${other.name}`;
      const ask = put(bench, other, one, good(other, year));
      await refused(bench, name, ask, unmade);
      compare.note(name, (await stored(bench)) === before ? null : "was stored");
      await compare.same(`${kind.name} by their own route`, 200, put(bench, kind, one, body));

      // What no host wrote is not told to anyone as if the caller could mend it.
      await tell(bench, one, [{ eventType: `${context}.parity.odd`, payload: {} }], 2);
      const strange = put(bench, kind, one, body);
      await compare.alone(`${kind.name}: an event nobody writes`, "typescript", strange, "front", 400);
      await compare.alone(`${kind.name}: an event nobody writes`, "native", strange, "front", 500);
    }
    await bench.sync();
    // Their pages stay behind that event, and nothing is put in force beside such a one.
    await settled(bench);
  }

  /** Somebody else has the document a change is of, for a moment or for longer. */
  async function heldUp(bench: Bench) {
    const { compare, databases } = bench;
    for (const kind of kinds) {
      const { one, year, body } = await begun(bench, kind);
      const streamId = `platform-policy.document-${one}`;
      const row = (client: PgPoolClient) =>
        client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
      const beside = (client: PgPoolClient, side: Side) =>
        createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
          {
            streamId,
            expectedVersion: 1,
            context: audit,
            events: [{ eventType: revised, payload: own(kind, one, year, { status: "inactive" }) }],
          },
        ]);
      for (const [name, hold, status] of [
        ["behind somebody else's", beside, 400],
        ["that waits for a moment", row, 200],
      ] as const) {
        await held.blocking(
          bench,
          hold,
          async (release) => {
            const answer = compare.same(`${kind.name}: a change ${name}`, status, put(bench, kind, one, body));
            await held.waiting(bench, context);
            await release();
            const { native } = await answer;
            if (status === 400) says(bench, `${kind.name}: a change ${name}`, native, moved);
          },
          context,
        );
        await align(bench);
        await bench.sync();
      }
      // One more is put in force only after what holds another that is.
      await bench.sync();
      const more = await begun(bench, kind);
      const other = `platform-policy.document-${more.one}`;
      const next = post(bench, kind, good(kind, 2_250 + made));
      const change = (expectedVersion: number) => (client: PgPoolClient, side: Side) =>
        createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
          {
            streamId: other,
            expectedVersion,
            context: audit,
            events: [{ eventType: revised, payload: own(kind, more.one, more.year) }],
          },
        ]);
      const itself = put(bench, kind, one, body);
      const look = (client: PgPoolClient) =>
        client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [other]);
      for (const [name, hold, status, ask] of [
        ["changed while another changes", change(1), 400, itself],
        ["changed while another is held", look, 200, itself],
        ["made while another changes", change(2), 400, next],
        ["made while another is held", look, 201, next],
      ] as const) {
        await held.blocking(
          bench,
          hold,
          async (release) => {
            const answer = compare.same(`${kind.name}: ${name}`, status, ask);
            await held.waiting(bench, context);
            await release();
            const { native } = await answer;
            if (status === 400) says(bench, `${kind.name}: ${name}`, native, moved);
          },
          context,
        );
        await align(bench);
        await bench.sync();
      }
      await unseen(bench, kind);
    }
    await bench.sync();
  }

  /** One that is out of force can be put in force, so nothing is stored beside one that is not shown as it is. */
  async function unseen(bench: Bench, kind: Kind) {
    const { compare } = bench;
    const { name: which } = kind;
    const doors = ["front", "back"] as const;
    const on = await begun(bench, kind);
    const off = await begun(bench, kind, "inactive");
    const change = ({ one, body }: typeof on, part: Line = {}) => put(bench, kind, one, { ...body, ...part });
    await compare.same(`${which}: put in force`, 200, change(off));
    const next = post(bench, kind, good(kind, 2_700 + made));
    for (const door of doors) {
      await refused(bench, `${which}: changed before another is shown in force, ${door}`, change(on), moved, door);
      await refused(bench, `${which}: made before another is shown in force, ${door}`, next, moved, door);
    }
    // What was refused may have used a position up, on one side or on both.
    await align(bench);
    // Its own events count, and not its page. What is ended is stored beside anything.
    await compare.same(`${which}: changed before it is shown in force`, 200, change(off), { door: "back" });
    const ended = { status: "inactive" };
    await compare.same(`${which}: ended before another is shown in force`, 200, change(on, ended));
    await align(bench);
    await bench.sync();
    await compare.same(`${which}: put in force again`, 200, change(on), { door: "back" });
    await bench.sync();

    // Its page does not show this one at all, so it cannot be put in force before it does.
    const fresh = await compare.same(
      `${which}: one out of force`,
      201,
      post(bench, kind, { ...good(kind, 2_701 + made), ...ended }),
    );
    // Nothing is put in force beside it either, but more are made out of force, by the same ids at both hosts.
    for (const door of doors) {
      await refused(bench, `${which}: changed before one out of force is shown, ${door}`, change(on), moved, door);
      await refused(bench, `${which}: made before one out of force is shown, ${door}`, next, moved, door);
      await align(bench);
      const name = `${which}: one more out of force, ${door}`;
      const more = await compare.same(name, 201, post(bench, kind, { ...good(kind, 2_702 + made), ...ended }), {
        door,
      });
      const [one, other] = sides.map((side) => more[side].json<Made>().id);
      compare.note(name, one === other ? null : "has an id of its own at each host");
    }
    await align(bench);
    const begin =
      (part: Line = {}): AskOf =>
      (side) =>
        put(bench, kind, fresh[side].json<Made>().id, { ...good(kind, 2_701 + made), ...part });
    for (const door of doors) {
      await refused(bench, `${which}: put in force before it is shown, ${door}`, begin(), moved, door);
      await refused(
        bench,
        `${which}: put in the way before it is shown, ${door}`,
        begin(during(on.year)),
        covered(on.one, kind),
        door,
      );
    }
    await align(bench);
    await compare.same(`${which}: changed out of force before it is shown`, 200, begin(ended));
    await align(bench);
    await bench.sync();
    await compare.same(`${which}: put in force when it is shown`, 200, begin());
    await bench.sync();

    // One that was just made in force is changed, and nothing else is.
    const latest = await compare.same(`${which}: one in force`, 201, next);
    const again: AskOf = (side) => put(bench, kind, latest[side].json<Made>().id, good(kind, 2_700 + made));
    for (const door of doors) {
      await refused(bench, `${which}: changed before a new one is shown, ${door}`, change(on), moved, door);
      await align(bench);
      await compare.same(`${which}: the new one changed, ${door}`, 200, again, { door });
    }
    await align(bench);
    await bench.sync();
  }

  /** The host dies before or while a change is stored, and a caller leaves before the answer. */
  async function failures(bench: Bench) {
    const { compare } = bench;
    const again = async (name: string, ask: Ask, right: number) => {
      const { native } = await compare.same(name, 200, ask);
      expected(bench, name, native, () => native.json<Made>().version, right);
    };
    const all = deaths(revised);
    for (const [n, death] of all.entries()) {
      const kind = kinds[n % kinds.length]!;
      const { one, body } = await begun(bench, kind);
      const ask = put(bench, kind, one, body);
      await dies(bench, death, ask, 400);
      await again(`changed after a death at ${death[0]}`, ask, death[2] ? 3 : 2);
    }
    const kind = kinds[0]!;
    const { one, body } = await begun(bench, kind);
    const ask = put(bench, kind, one, body);
    await leaves(bench, all[0][1], ask, 1);
    await again("changed after a caller left", ask, 3);
    await bench.sync();

    // One that is made is made once, whatever its caller heard. The page is behind until it is told.
    for (const [n, death] of deaths(created).entries()) {
      const next = post(bench, kind, good(kind, 2_290 + n));
      await dies(bench, death, next, 400, 201);
      if (death[2]) await refused(bench, `made again after a death at ${death[0]}`, next, moved);
      else await compare.same(`made after a death at ${death[0]}`, 201, next);
      await align(bench);
      await bench.sync();
      const { native } = await compare.same(`made once more after ${death[0]}`, 400, next);
      compare.note(`made once more after ${death[0]}`, native.text.includes("already covers") ? null : native.text);
    }
  }

  /** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
  async function races(bench: Bench) {
    const { compare } = bench;
    for (const [which, kind] of kinds.entries()) {
      const { one, body } = await begun(bench, kind);
      const changes = times(() => put(bench, kind, one, body));
      const answers = await crowd(bench, `${kind.name}: one changed many times`, [200, 400], changes, (done) => done);
      const versions = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Made>().version);
      const inOrder = versions.sort((left, right) => left - right).every((version, n) => version === n + 2);
      compare.note(`${kind.name}: versions`, inOrder ? null : versions.join());
      await bench.sync();
      // They saw the same policy, so one of them is put in force. Those that are not are no matter.
      for (const [name, year] of [
        ["one for the same time", () => 2_300 + 100 * which],
        ["one for a time of its own", (n: number) => 2_310 + 100 * which + n],
      ] as const) {
        const many = times((n) => post(bench, kind, good(kind, year(n))));
        const told = await crowd(bench, `${kind.name}: many make ${name}`, [201, 400], many, (done) => done);
        const done = told.filter(({ status }) => status === 201).length;
        compare.note(`${kind.name}: many make ${name}`, done === 1 ? null : `${done} are in force`);
        await bench.sync();
      }
      // Two that are out of force, and one that is not there yet, are put in force for one time.
      const [first, second] = [await begun(bench, kind, "inactive"), await begun(bench, kind, "inactive")];
      const same = good(kind, 2_600 + 100 * which);
      const any = times((n) =>
        n % 3 ? put(bench, kind, (n % 3 === 1 ? first : second).one, same) : post(bench, kind, same),
      );
      const begunAtOnce = await atOnce(bench, `${kind.name}: some are put in force for one time`, [200, 201, 400], any);
      const winners = new Set(begunAtOnce.filter(({ status }) => status < 300).map((answer) => answer.json<Made>().id));
      compare.note(`${kind.name}: put in force for one time`, winners.size === 1 ? null : `${winners.size} are`);
      await bench.sync();
      const idle = times((n) => post(bench, kind, { ...good(kind, 2_340 + 100 * which + n), status: "inactive" }));
      await crowd(bench, `${kind.name}: many are made that are not in force`, [201], idle, (done) => done);
    }
    await bench.sync();
    await gaps(bench);
  }

  return { refused, refusals, writers, across, most, histories, heldUp, failures, races };
}
