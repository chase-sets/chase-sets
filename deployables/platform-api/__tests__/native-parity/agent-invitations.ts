import { createHash } from "node:crypto";
import { keysOf, sameKept, throwAway } from "./agent-call-logs";
import { expected, nobody, told, unavailable, wrong } from "./agent-calls";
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
  type Given,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import { invite as waiting, looking, sent, type Invitation } from "./auth-invitations";
import { elsewhere, keeping, post } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { strike, trap } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { proxiedHost } from "./hosts";
import { committing, events, inserted } from "./identity-attempts";
import { tell } from "./identity-fixtures";

const invite = "identity.create-and-send-invitation";
const inviteAgain = "identity.resend-and-send-invitation";
const link = "/invitations/acceptance-link/request";

/** What an operator agrees to, in the words of each. */
const sentences = {
  [invite]: "Create and Send Invitation.",
  [inviteAgain]: "Resend and Send Invitation.",
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];
const { asks, alike } = changesOf("identity", sentences);

const notSent = "The invitation was saved, but its acceptance email could not be sent.";
const missing = "Invitation not found.";
const over = "Only pending invitations can change.";
const later = "2027-12-01T00:00:00.000Z";
const past = "2026-12-01T00:00:00.000Z";
const email = "invited-by-an-agent@example.test";
/** An account only Identity knows of until Auth has read what it stored. */
const shop = id("acc", 880);

/** Each with arguments that fit, about what nobody has. */
const ofNobody: Readonly<Record<Change, Row>> = {
  [invite]: { accountId: id("acc", 9_998), email, roleKey: "viewer" },
  [inviteAgain]: { invitationId: id("ivt", 9_998), expiresAt: later },
};

/** How many events Identity stored, and how many emails Auth keeps. */
type Left = readonly [events: number, emails: number];
const nothing: Left = [0, 0];
const all: Left = [2, 1];

async function counted(bench: Bench): Promise<Left> {
  const { rows } = await bench.databases
    .on("native", "auth")
    .query<{ count: string }>("SELECT count(*) FROM notification_outbox");
  return [await events(bench), Number(rows[0]!.count)];
}

async function grew(bench: Bench, name: string, before: Left, wanted: Left) {
  const now = await counted(bench);
  found(bench, `${name}: events and emails`, `${now[0] - before[0]} ${now[1] - before[1]}`, wanted.join(" "));
}

/** Auth reads what Identity stores while somebody asks, as the worker has it do. */
async function reading<Result>(bench: Bench, asked: Promise<Result>): Promise<Result> {
  let isOver = false;
  const done = asked.finally(() => {
    isOver = true;
  });
  const reads = (async () => {
    while (!isOver) {
      await bench.sync();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  const [result] = await Promise.all([done, reads]);
  return result;
}

type How = Readonly<{
  /** Auth reads nothing meanwhile. */
  isBehind?: true;
  from?: Readonly<Record<string, string>>;
}>;

/**
 * Asks for one, and again at the other host. `wanted` is the words it is refused in, and `left` what is stored
 * then. The second answer is the first, and nothing more is stored or sent.
 */
async function makes(
  bench: Bench,
  name: string,
  tool: Change,
  given: Given,
  wanted: string | null,
  left: Left,
  { isBehind, from = elsewhere() }: How = {},
) {
  const ask = asks(tool, given, { ...operator(bench), ...from });
  const before = await counted(bench);
  const asked = alike(bench, name, 200, ask);
  const answers = await (isBehind || tool === inviteAgain ? asked : reading(bench, asked));
  expected(bench, name, answers, wanted);
  await grew(bench, name, before, left);
  const second = await alike(bench, `${name}, again`, 200, ask, "back");
  found(bench, `${name}, again: its words`, wrong(second), wrong(answers));
  await grew(bench, `${name}, again`, before, left);
  return answers;
}

const until = ({ invitationId }: Pick<Invitation, "invitationId">, expiresAt = later): Row => ({
  invitationId,
  expiresAt,
});

/** The link sent last lets its owner accept, at either host, and leads to the invitation at `site`. */
async function letsIn(bench: Bench, name: string, of: (side: Side) => string, site = "https://shop.example") {
  const tokens = {
    native: await sent(bench, "native", { invitationId: of("native") }),
    typescript: await sent(bench, "typescript", { invitationId: of("typescript") }),
  };
  const ask = (side: Side): Ask => looking(bench, { invitationId: of(side), token: tokens[side].at(-1) ?? "" });
  for (const door of doors) {
    const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask, { door });
    found(bench, `${name}, ${door}`, native.json<{ status: string }>().status, "pending");
  }
  const { rows } = await bench.databases.on("native", "auth").query<{ link: string }>(
    `SELECT message_json::jsonb->'templateData'->>'invitationLink' AS link FROM notification_outbox
      WHERE message_json::text LIKE '%' || $1 || '%' ORDER BY outbox_id DESC LIMIT 1`,
    [of("native")],
  );
  const leads = new URL(rows[0]?.link ?? "http://nowhere.test");
  found(bench, `${name}: where it leads`, `${leads.origin}${leads.pathname}`, `${site}/invite/${of("native")}`);
}

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await counted(bench);
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, asks(tool, ofNobody[tool], headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  await grew(bench, "who may not", before, nothing);
  const none = await bench.databases.control().query(`SELECT FROM ${keysOf("native")}`);
  found(bench, "the keys of who may not", none.rows.length, 0);
  await sameKept(bench, "what was kept of every caller", 20);
  await granted(bench, 1, "platform-admin", accounts.owner);
  for (const side of sides)
    await tell(bench.databases.on(side, "identity"), "account", shop, [
      ["created", { accountId: shop, name: "Inviting", accountType: "personal", displayName: "Inviting" }],
    ]);
}

/** What is refused before anything is stored. */
export async function misfits(bench: Bench) {
  const invalid = "Invalid MCP tool arguments.";
  for (const tool of changes) {
    const fits = ofNobody[tool];
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["nothing but its key", {}],
      ...Object.keys(fits).map((left) => [`no ${left}`, { ...fits, [left]: undefined }] as const),
      ...Object.keys(fits).map((left) => [`a number for its ${left}`, { ...fits, [left]: 5 }] as const),
    ] as const) {
      const its = `${tool} given ${name}`;
      const answers = await alike(bench, its, 200, asks(tool, given, operator(bench)));
      found(bench, its, wrong(answers)?.startsWith(invalid), true);
    }
  }
  const good = { accountId: shop, email, roleKey: "viewer" };
  const one = await waiting(bench);
  const ended = await waiting(bench, { then: [["cancelled", {}]] });
  for (const [name, tool, given, words] of [
    ["to nowhere", invite, ofNobody[invite], "Account not found."],
    ["to no account", invite, { ...good, accountId: "" }, "accountId must start with acc_."],
    ["to what is no account", invite, { ...good, accountId: "shop" }, "accountId must start with acc_."],
    ["of nobody", invite, { ...good, email: " " }, "email is required."],
    ["again: of nobody", inviteAgain, ofNobody[inviteAgain], missing],
    [
      "again: of nothing",
      inviteAgain,
      { ...ofNobody[inviteAgain], invitationId: "" },
      "invitationId must start with ivt_.",
    ],
    ["again: until soon", inviteAgain, until(one, "soon"), "expiresAt must be a valid timestamp."],
    ["again: until nothing", inviteAgain, until(one, " "), "expiresAt is required."],
    ["again: one that was cancelled", inviteAgain, until(ended), over],
  ] as const)
    await makes(bench, `an invitation ${name}`, tool, given, words, nothing, { isBehind: true });
  await sameKept(bench, "what was kept of misfits", 25);
  await sameKeys(bench, "the keys of misfits", 9);
}

export async function invited(bench: Bench) {
  const good = { accountId: shop, email: ` ${email.toUpperCase()}\u00a0`, roleKey: "viewer" };
  for (const roleKey of ["viewer", "owner"]) {
    const name = `an invitation as ${roleKey}`;
    const answers = await makes(bench, name, invite, { ...good, roleKey }, null, all);
    const { version, status } = content(answers.native) ?? {};
    found(bench, name, `${String(version)} ${String(status)}`, "1 pending");
    await letsIn(bench, `the link of ${name}`, (side) => String(content(answers[side])?.id));
  }
  // Auth does not know of it in time, and is told of it later.
  const early = "an invitation Auth has not read";
  await makes(bench, early, invite, { ...good, email: "early@example.test" }, notSent, [1, 0], { isBehind: true });
  await bench.sync();
  const made = async (side: Side) => {
    const { rows } = await bench.databases.on(side, "auth").query<{
      id: string;
    }>("SELECT invitation_id AS id FROM auth_identity_invitations WHERE email = 'early@example.test'");
    return rows[0]?.id ?? "";
  };
  const ids = { native: await made("native"), typescript: await made("typescript") };
  const given = (side: Side) => until({ invitationId: ids[side] });
  await makes(bench, `${early}, sent later`, inviteAgain, given, null, all);
  await letsIn(bench, `the link of ${early}`, (side) => ids[side]);
  await sameKept(bench, "what was kept of invitations", 8);
  await sameKeys(bench, "the keys of invitations", 4, true);
}

export async function again(bench: Bench) {
  const one = await waiting(bench);
  const of = () => one.invitationId;
  const first = await makes(bench, "one sent again", inviteAgain, until(one), null, all);
  found(bench, "one sent again", content(first.native)?.version, 3);
  await letsIn(bench, "the link of one sent again", of);
  await makes(bench, "one sent once more", inviteAgain, until(one, " 2027-12-01T02:00:00+02:00 "), null, all);
  await letsIn(bench, "the link of one sent once more", of);
  const proxied = { "x-forwarded-host": proxiedHost, "x-forwarded-proto": "https", ...elsewhere() };
  await makes(bench, "one sent from a site", inviteAgain, until(one), null, all, { from: proxied });
  await letsIn(bench, "the link of one sent from a site", of, `https://${proxiedHost}`);
  await makes(bench, "one sent from nowhere", inviteAgain, until(await waiting(bench)), null, all, { from: {} });
  await sameKept(bench, "what was kept of more links", 8);
  await sameKeys(bench, "the keys of more links", 4);
}

/** The invitation is there all the same, and its caller is told so. */
export async function unsent(bench: Bench) {
  for (const [name, how, expiresAt] of [
    ["one Auth does not know", { row: "none" }, later],
    ["one that was accepted", { row: { status: "accepted" } }, later],
    ["one that is over already", {}, past],
  ] as const)
    await makes(bench, name, inviteAgain, until(await waiting(bench, how), expiresAt), notSent, [1, 0]);
  await bench.admit({ mode: "invitation", disposableEmailMode: "enforce" });
  const forAWhile = await waiting(bench, { row: { email: "asked-by-an-agent@yopmail.com" } });
  await makes(bench, "to an address for a while", inviteAgain, until(forAWhile), notSent, [1, 0]);
  await bench.admit();
  await makes(bench, "to an address for a while, let by", inviteAgain, until(forAWhile), null, all);
  await sameKept(bench, "what was kept of what was not sent", 10);
  await sameKeys(bench, "the keys of what was not sent", 5);
}

/** Three an hour are the last for an invitation, and ten for where its caller is. */
export async function limited(bench: Bench) {
  const one = await waiting(bench);
  for (let n = 0; n < 3; n += 1) await makes(bench, `link ${n} of three`, inviteAgain, until(one), null, all);
  await makes(bench, "a fourth link", inviteAgain, until(one), notSent, [1, 0]);
  const near = "2001:db8:53::1";
  for (let n = 0; n < 10; n += 1) {
    const ask = post(bench, link, { invitationId: id("ivt", 9_100 + n) }, "nobody", { "x-forwarded-for": near });
    await bench.compare.same(`${n} of a place`, 404, ask);
  }
  const other = until(await waiting(bench));
  for (const from of [near, `198.51.100.7, ${near}`, `${near}, 10.0.0.1`])
    await makes(bench, `from a place that is full, ${from}`, inviteAgain, other, notSent, [1, 0], {
      from: { "x-forwarded-for": from },
    });
  await makes(bench, "from elsewhere", inviteAgain, other, null, all);
  await sameKept(bench, "what was kept of many links", 16);
  await sameKeys(bench, "the keys of many links", 8);
}

export async function failures(bench: Bench) {
  const { databases } = bench;
  const mail = keeping("notification_outbox");
  const issued = inserted("identity.invitation.acceptance-token-issued");
  for (const [name, context, fails, left] of [
    ["a link Identity cannot store", "identity", issued, [1, 0]],
    ["an email Auth cannot keep", "auth", mail, [2, 0]],
  ] as const) {
    const given = until(await waiting(bench));
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, fails)));
    await makes(bench, name, inviteAgain, given, notSent, left);
    for (const drop of undo) await drop();
    await makes(bench, `${name}, until it can`, inviteAgain, given, null, all);
  }
  const without = async (context: "auth" | "identity", table: string, then: () => Promise<unknown>) => {
    const on = (sql: string) => Promise.all(sides.map((side) => databases.on(side, context).query(sql)));
    await on(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    await then();
    await on(`ALTER TABLE ${table}_away RENAME TO ${table}`);
  };
  const given = until(await waiting(bench));
  await without("auth", "auth_identity_invitations", () =>
    makes(bench, "what Auth cannot look up", inviteAgain, given, notSent, [1, 0]),
  );
  // Nobody knows what came of this one, and its key stays used.
  const ask = asks(inviteAgain, given, { ...operator(bench), ...elsewhere() });
  const before = await counted(bench);
  const its = "what Identity cannot look up";
  await without("identity", "identity_invitations", async () =>
    expected(bench, its, await alike(bench, its, 200, ask), `${internal} ${unknown}`),
  );
  for (const door of doors)
    expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  await grew(bench, its, before, nothing);
  await sameKept(bench, "what was kept of failures", 10);
  await sameKeys(bench, "the keys of failures", 6);
}

/**
 * Both sides have stored the same. The TypeScript API asks itself for the link in a request with a trace of its own,
 * so which trace something belongs to is left out.
 */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  await links(bench);
  const whole = (table: string, order: string) =>
    `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`;
  for (const [name, context, sql] of [
    [
      "the events",
      "identity",
      `SELECT (to_jsonb(row) - 'trace_id' - 'span_id' - 'parent_span_id')::text AS row
        FROM event_store_events row ORDER BY global_position`,
    ],
    ["the streams", "identity", whole("event_store_streams", "stream_id")],
    ["the invitations", "auth", whole("auth_identity_invitations", "invitation_id")],
    [
      "the emails",
      "auth",
      `SELECT regexp_replace(
          regexp_replace(
            (to_jsonb(row) - 'outbox_id' - 'delivery_id' - 'correlation_id')::text,
            'invite_[0-9a-f]{36}', 'a token', 'g'
          ), '(correlationId[^0-9a-f]+)[0-9a-f]{32}', '\\1its own', 'g'
        ) AS row FROM notification_outbox row ORDER BY outbox_id`,
    ],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, context), sql);
    compare.note(`${name} at all`, rows > 10 ? null : `only ${rows}`);
  }
}

/** Each link that is stored is known by the hash of what was sent, or else of what nobody was sent, on both sides alike. */
async function links({ compare, databases }: Bench) {
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const mails = await databases
        .on(side, "auth")
        .query<{
          token: string | null;
        }>("SELECT substring(message_json::text FROM 'invite_[0-9a-f]{36}') AS token FROM notification_outbox");
      const sent = mails.rows.map(({ token }) =>
        createHash("sha256")
          .update(token ?? "")
          .digest("hex"),
      );
      const stored = await databases.on(side, "identity").query<{ hash: string }>(
        `SELECT payload->>'tokenHash' AS hash FROM event_store_events
          WHERE event_type = 'identity.invitation.acceptance-token-issued' ORDER BY global_position`,
      );
      return stored.rows.map(({ hash }) => ({ hash, isSent: sent.includes(hash) }));
    }),
  );
  const became = (all: typeof typescript) => all!.map(({ isSent }) => (isSent ? "sent" : "kept")).join(" ");
  const said = became(native);
  compare.note("the links", said === became(typescript) ? null : `are ${said}, not ${became(typescript)}`);
  compare.note("the links that were sent", said.split("sent").length > 5 ? null : `are ${said}`);
  for (const [n, { hash }] of typescript!.entries()) if (native![n]) compare.twins.pair(hash, native![n].hash);
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One key invites somebody once, however many ask at once and wherever the host dies. */
export async function crowds(bench: Bench) {
  const ask = (tool: Change, given: Row) => asks(tool, given, { ...operator(bench), ...elsewhere() })("native");
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });
  const good = { accountId: shop, email: "invited-once@example.test", roleKey: "viewer" };

  let before = await counted(bench);
  const once = ask(invite, good);
  const crowd = Array.from({ length: 8 }, () => once);
  const told = await reading(bench, atOnce(bench, "one key many times", [200], crowd));
  const odd = told.map(words).filter((it) => it !== null && it !== inProgress);
  found(bench, "what else is told of one key", odd.join(), "");
  await grew(bench, "one key many times", before, all);

  const [created, resent, issued] = ["created", "resent", "acceptance-token-issued"].map(
    (type) => `identity.invitation.${type}`,
  ) as [string, string, string];
  const mail = keeping("notification_outbox");
  const kept = {
    ...mail,
    kind: "CONSTRAINT",
    on: "AFTER INSERT ON notification_outbox DEFERRABLE INITIALLY DEFERRED",
  } as const;
  for (const [name, tool, context, dies, isStored, left] of [
    ["before it is stored", invite, "identity", inserted(created), false, [0, 0]],
    ["as it is stored", invite, "identity", committing(created), true, [1, 0]],
    ["before its link is stored", invite, "identity", inserted(issued), false, [1, 0]],
    ["as it is stored again", inviteAgain, "identity", committing(resent), true, [1, 0]],
    ["as its link is stored", inviteAgain, "identity", committing(issued), true, [2, 0]],
    ["before its email is kept", inviteAgain, "auth", mail, false, [2, 0]],
    ["as its email is kept", inviteAgain, "auth", kept, true, [2, 1]],
  ] as const) {
    const given = tool === invite ? good : until(await waiting(bench));
    const asked = ask(tool, given);
    before = await counted(bench);
    const struck = strike(bench, context, name, asked, dies, isStored);
    await (tool === invite ? reading(bench, struck) : struck);
    await grew(bench, name, before, left);
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, asked, door), wanted);
      await bench.databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    await grew(bench, `${name}, in the end`, before, left);
    if (tool === invite) continue;
    // Whoever looks it up finds it waiting, and has the link sent under another key.
    const next = await counted(bench);
    expected(bench, `${name}, under another key`, await alone(bench, `${name}, anew`, ask(tool, given)), null);
    await grew(bench, `${name}, under another key`, next, all);
  }
  await forget(bench);
  await throwAway(bench);
}

/** A tool is the TypeScript's unless both of its routes are answered here, and is counted and kept there alone. */
export async function left(bench: Bench) {
  const contexts = (names: string) => ({ PLATFORM_API_NATIVE_CONTEXTS: names });
  const except = (route: string) => ({ PLATFORM_API_NATIVE_EXCEPT: route });
  for (const [name, settings, those] of [
    ["Identity is left", contexts("agent-tools,auth"), changes],
    ["Auth is left", contexts("agent-tools,identity"), changes],
    ["the route of the link is left", except(`POST /api/auth${link}`), changes],
    ["the route that invites is left", except("POST /api/identity/invitations"), [invite]],
    ["the route that invites again is left", except("POST /api/identity/invitations/{id}/resend"), [inviteAgain]],
  ] as const) {
    await bench.restart(settings);
    // The host before this one may have kept its last call a little later.
    await throwAway(bench);
    for (const tool of changes) {
      const its = `${tool}, where ${name}`;
      const relayed = (those as readonly Change[]).includes(tool);
      const answers = await bench.compare.same(its, 200, asks(tool, ofNobody[tool], operator(bench)), {
        told,
        relayed,
      });
      expected(bench, its, answers, tool === invite ? "Account not found." : missing);
    }
    await sameKept(bench, `what was kept where ${name}`, 2);
    await sameKeys(bench, `the keys where ${name}`, 2);
  }
  await bench.restart();
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? changes : ([inviteAgain] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
        const answers = await alike(bench, its, 200, asks(tool, ofNobody[tool], headers));
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await forget(bench);
}

/** A link that was not sent is logged, and no log says who was invited or what lets them in. */
export async function logs({ compare, fixture, hosts }: Bench) {
  const own = hosts.logs();
  const isLogged = own.includes("auth.invitation-acceptance-link.not-sent");
  compare.note("the logs", isLogged ? null : "do not say that a link was not sent");
  for (const [name, text] of [
    ["the logs", own],
    ["what was exported", hosts.exported()],
  ] as const) {
    compare.note(name, /\binvite_[0-9a-f]/u.test(text) ? "hold what lets somebody accept" : null);
    for (const one of [
      ...fixture.secrets,
      ...minted,
      email,
      "asked-",
      "early@",
      "invited-once",
      "/invite/",
      "changed 1",
    ])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
  }
}
