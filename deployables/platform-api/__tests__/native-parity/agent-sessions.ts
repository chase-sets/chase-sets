import { module as authModule } from "@chase-sets/auth";
import { keysOf, sameKept } from "./agent-call-logs";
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
  type Done,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import { freed } from "./agent-reads";
import { invented, more, mover, others, owned, session, spare } from "./auth-fixtures";
import { belongs, bothWait, closed, recovered, relied, without } from "./auth-sessions";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { strike, trap } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, events, inserted } from "./identity-attempts";
import { chained } from "./pricing-configuration";

const list = "auth.list-sessions";
const get = "auth.get-session";
const revoke = "auth.revoke-session";
const move = "auth.switch-session-account";

/** What an operator agrees to, in the words of each. */
const sentences = {
  [revoke]: "Revoke Session.",
  [move]: "Switch Session Account.",
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];
const { asks, alike, change } = changesOf("auth", sentences);

const missing = "Session not found.";
const notActive = "Only active sessions can change.";
const notTheirs = "Session cannot switch to an unavailable account.";
const revoked = "auth.session.revoked";

/** Each with arguments that fit, about a sign-in nobody has. */
const ofNobody: Readonly<Record<Change, Row>> = {
  [revoke]: { sessionId: session.nobodys },
  [move]: { sessionId: session.nobodys, accountId: accounts.owner },
};
const active = (version: number, stored = 1): Done => ({ version, status: "active", stored });
const over = (version: number, stored = 1): Done => ({ version, status: "revoked", stored });
const to = (sessionId: string, accountId: string): Row => ({ sessionId, accountId });

/** Asks for a read, which stores nothing but that it was asked for. */
const reads = (bench: Bench, name: string, tool: string, given: Row, door: Door = "front") =>
  same(bench.compare, name, 200, call(tool, given, operator(bench)), { door });

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await events(bench, "native", "auth");
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers)) {
    const wanted = may === null ? nobody : unavailable;
    const status = may === null ? 401 : 200;
    for (const [tool, given] of [
      [list, {}],
      [get, { sessionId: session.current }],
    ] as const) {
      const its = `${tool} for ${name}`;
      expected(bench, its, await same(bench.compare, its, status, call(tool, given, headers)), wanted);
    }
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      expected(bench, its, await alike(bench, its, status, asks(tool, ofNobody[tool], headers)), wanted);
    }
  }
  found(bench, "the events of who may not", await events(bench, "native", "auth"), before);
  const none = await bench.databases.control().query(`SELECT FROM ${keysOf("native")}`);
  found(bench, "the keys of who may not", none.rows.length, 0);
  await sameKept(bench, "what was kept of every caller", 60);
  await granted(bench, 1, "platform-admin", accounts.owner);
}

/** What is refused before anything is looked for, and what is not there. */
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
    await change(bench, `${tool} of nobody`, tool, fits, missing);
    await change(bench, `${tool} of nothing`, tool, { ...fits, sessionId: "" }, "sessionId is required.");
    for (const odd of [" ", "nothing", ` ${session.current}`, session.current.toLowerCase(), id("usr", 1)])
      await change(bench, `${tool} of ${JSON.stringify(odd)}`, tool, { ...fits, sessionId: odd }, missing);
  }
  await change(bench, "moved to nothing", move, to(session.nobodys, ""), "accountId is required.");
  for (const odd of [" ", "acc", ` ${accounts.owner}`, accounts.owner.toUpperCase(), id("usr", 1)])
    await change(
      bench,
      `moved to ${JSON.stringify(odd)}`,
      move,
      to(session.nobodys, odd),
      "Expected 'acc_' id prefix.",
    );
  for (const [name, tool, given] of [
    ["a list by more than it takes", list, { userId: id("usr", 1) }],
    ["a list by half a page", list, { limit: 1.5 }],
    ["a list by a word", list, { limit: "5" }],
    ["a list by nothing", list, { offset: null }],
    ["a list by a number", list, { search: 5 }],
    ["one without its id", get, {}],
    ["one by a number", get, { sessionId: 5 }],
  ] as const)
    found(bench, name, wrong(await reads(bench, name, tool, given))?.startsWith(invalid), true);
  await sameKept(bench, "what was kept of misfits", 30);
  await sameKeys(bench, "the keys of misfits", 10);
}

/** An operator is told of everybody's. */
export async function listed(bench: Bench) {
  const every = owned + others + more;
  for (const [given, total, count] of [
    [{}, every, 50],
    [{ limit: 500 }, every, every],
    [{ limit: 501 }, every, every],
    [{ limit: 3, offset: 3 }, every, 3],
    [{ limit: 0, offset: 0 }, every, 50],
    [{ limit: -1 }, every, 1],
    [{ limit: 1e300 }, every, every],
    [{ offset: 50 }, every, every - 50],
    [{ offset: -5, limit: 2 }, every, 2],
    [{ offset: 99_999 }, every, 0],
    [{ offset: 1e300 }, every, 0],
    [{ status: "revoked" }, 7, 7],
    [{ status: "expired", limit: 500 }, 8, 8],
    [{ status: "Active" }, 0, 0],
    [{ status: " active" }, 0, 0],
    [{ status: "", search: "" }, every, 50],
    [{ search: "Juniper" }, owned, owned],
    [{ search: " Juniper" }, 0, 0],
    [{ search: invented.email.toUpperCase() }, owned, owned],
    [{ search: accounts.platform }, 1, 1],
    [{ search: id("usr", 99) }, 1, 1],
    [{ search: "phone_code", limit: 1 }, more / 2, 1],
    [{ search: "50%" }, 1, 1],
    [{ search: "under_s" }, 1, 1],
    [{ search: "\\" }, 1, 1],
    [{ search: "\u00e9clair&limit=1" }, 0, 0],
    [{ search: "\u00e9clair" }, 1, 1],
  ] as const) {
    const its = `sign-ins by ${JSON.stringify(given)}`;
    const answers = await reads(bench, its, list, given);
    expected(bench, its, answers, null);
    const { items, ...page } = (content(answers.native) ?? {}) as Readonly<{ items?: readonly unknown[] }>;
    found(bench, its, JSON.stringify([page, items?.length]), JSON.stringify([{ total, count }, count]));
  }
  await sameKept(bench, "what was kept of lists", 25);
}

export async function one(bench: Bench) {
  for (const [name, sessionId] of Object.entries(session)) {
    const its = `a sign-in: ${name}`;
    const answers = await reads(bench, its, get, { sessionId });
    expected(bench, its, answers, name === "nobodys" ? missing : null);
    if (name !== "nobodys") found(bench, its, content(answers.native)?.session_id, sessionId);
  }
  for (const [sessionId, words] of [
    ["", "sessionId is required."],
    [" ", missing],
    [` ${session.current}`, missing],
    [session.current.toLowerCase(), missing],
    ["s".repeat(4_000), missing],
  ] as const) {
    const its = `a sign-in by ${JSON.stringify(sessionId.slice(0, 40))}`;
    expected(bench, its, await reads(bench, its, get, { sessionId }), words);
  }
  await sameKept(bench, "what was kept of reads", 15);
}

export async function ended(bench: Bench) {
  // The sign-ins that began in their streams alone.
  await change(bench, "one that is not applied yet", revoke, { sessionId: spare.left.sessionId }, missing);
  await bench.sync();
  const { sessionId, headers } = spare["ended by an administrator"];
  await change(bench, "ended", revoke, { sessionId }, over(2));
  for (const door of doors)
    await bench.compare.same(`ended, and asked at the ${door}`, 401, bench.at("/sessions", "nobody", { headers }), {
      door,
    });
  await change(bench, "ended under another key", revoke, { sessionId }, over(2, 0));
  await change(bench, "moved once it has ended", move, to(sessionId, accounts.stranger), notActive);
  const never = "Session must be created first.";
  await change(bench, "one that never began, ended", revoke, { sessionId: session.current }, never);
  await change(bench, "one that never began, moved", move, to(session.current, accounts.owner), never);
  const ranOut = spare.over.sessionId;
  for (const side of sides)
    await authModule.createServices(bench.databases.on(side, "auth"), {}).sessions.commandHandler({
      streamId: `auth.session-${ranOut}`,
      command: { type: "ExpireSession" },
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", mover), forAccountId: accounts.owner },
      } as never,
    });
  await change(bench, "one that ran out, ended", revoke, { sessionId: ranOut }, notActive);
  await change(bench, "one that ran out, moved", move, to(ranOut, accounts.stranger), notActive);
  await bench.sync();
  const its = "one that ended, as it is told";
  found(bench, its, content((await reads(bench, its, get, { sessionId })).native)?.status, "revoked");
  await sameKept(bench, "what was kept of ends", 15);
  await sameKeys(bench, "the keys of ends", 8);
}

export async function moved(bench: Bench) {
  const { sessionId } = spare.moved;
  await change(
    bench,
    "moved to where it is",
    move,
    to(sessionId, accounts.owner),
    "Session is already active for that account.",
  );
  for (const account of [accounts.platform, "acc_", `${accounts.stranger} `])
    await change(bench, `moved to ${JSON.stringify(account)}`, move, to(sessionId, account), notTheirs);
  await change(bench, "moved", move, to(sessionId, accounts.stranger), active(2));
  await change(bench, "moved on", move, to(sessionId, accounts.recovery), active(3));
  await belongs(bench, accounts.stranger, false);
  await change(bench, "moved where they are nobody", move, to(sessionId, accounts.stranger), notTheirs);
  await belongs(bench, accounts.stranger, true);
  await change(bench, "moved where they are somebody again", move, to(sessionId, accounts.stranger), active(4));
  await change(bench, "ended after it was moved", revoke, { sessionId }, over(5));
  await sameKept(bench, "what was kept of moves", 15);
  await sameKeys(bench, "the keys of moves", 8);
}

/** One that moves waits until the grants that rest on it are closed, and one that ends does not. */
export async function relying(bench: Bench) {
  const { sessionId } = spare["relied on"];
  await relied(bench, sessionId);
  await change(bench, "one others rely on, moved", move, to(sessionId, accounts.stranger), active(2));
  await closed(bench, "the grants of one that moved", sessionId, "OPEN");
  const back = to(sessionId, accounts.owner);
  await without(bench, "event_configuration_guard_history", () =>
    change(bench, "moved while Marketplace cannot be asked", move, back, null),
  );
  await change(bench, "moved once Marketplace can be asked", move, back, active(3));
  await without(bench, "event_configuration_store_identity", () =>
    change(bench, "ended while Marketplace cannot be asked", revoke, { sessionId }, over(4)),
  );
  await closed(bench, "the grants of one that ended alone", sessionId, "BLOCKED");
  await recovered(bench, "the grants of one that ended alone, later", sessionId);
  await sameKept(bench, "what was kept of what others rely on", 8);
  await sameKeys(bench, "the keys of what others rely on", 4);
}

/** Somebody else changes what rests on it. */
export async function stalled(bench: Bench) {
  const { sessionId } = spare.held;
  const clients = await Promise.all(sides.map((side) => bench.databases.on(side, "auth").connect()));
  try {
    for (const client of clients) {
      await client.query("BEGIN");
      const lock = "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
      await client.query(lock, [`session/${sessionId}`]);
    }
    await change(bench, "ended while it is held for long", revoke, { sessionId }, null);
    const its = "ended while it is held for a moment";
    const asked = alike(bench, its, 200, asks(revoke, { sessionId }, operator(bench)));
    await bothWait(clients);
    for (const client of clients) await client.query("COMMIT");
    const answers = await asked;
    expected(bench, its, answers, null);
    found(bench, its, content(answers.native)?.version, 2);
  } finally {
    for (const client of clients) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  await sameKept(bench, "what was kept of one that is held", 3);
  await sameKeys(bench, "the keys of one that is held", 2);
}

/** Where a database fails, nobody knows what came of a change, and its key stays used. */
export async function failures(bench: Bench) {
  const { databases } = bench;
  const rename = async (from: string, name: string) => {
    for (const side of sides) await databases.on(side, "auth").query(`ALTER TABLE ${from} RENAME TO ${name}`);
  };
  const { sessionId } = spare["left behind"];
  // Who somebody is, is read from the memberships too.
  const memberships = "auth_identity_user_memberships";
  await rename(memberships, `${memberships}_away`);
  const moving = asks(move, to(sessionId, accounts.stranger), operator(bench));
  await alike(bench, `${move} without ${memberships}`, 500, moving);
  await rename(`${memberships}_away`, memberships);
  const history = "event_configuration_guard_history";
  const breaking = {
    "that is not stored": async () => {
      const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "auth"), true, inserted(revoked))));
      return () => Promise.all(undo.map((it) => it()));
    },
    [`without ${history}`]: async () => {
      await rename(history, `${history}_away`);
      return () => rename(`${history}_away`, history);
    },
  };
  for (const [how, broken] of Object.entries(breaking)) {
    const its = `${revoke} ${how}`;
    const ask = asks(revoke, { sessionId }, operator(bench));
    const whole = await broken();
    const answers = await alike(bench, its, 200, ask);
    await whole();
    expected(bench, its, answers, `${internal} ${unknown}`);
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  }
  await change(bench, "a change once all is there", revoke, { sessionId }, over(2));
  await sameKept(bench, "what was kept of failures", 4);
  await sameKeys(bench, "the keys of failures", 3);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  for (const [table, order] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["event_configuration_store_identity", "store_id"],
    ["identity_sessions", "session_id"],
    ["identity_session_tokens", "session_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "auth");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  const closings = ["auth", "marketplace"] as const;
  for (const context of closings)
    await compare.rows(
      `the journals of ${context}`,
      (side) => databases.on(side, context),
      `SELECT concat_ws(' ', role, key, sequence, record::text) AS row
        FROM event_configuration_guard_history ORDER BY role, key, sequence`,
    );
  await chained(bench, sides, closings);
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One key changes something once, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  const { databases } = bench;
  const count = () => events(bench, "native", "auth");
  const ask = (tool: Change, given: Row) => asks(tool, given, operator(bench))("native");
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });

  let before = await count();
  const once = ask(move, to(spare["race of moves"].sessionId, accounts.stranger));
  const told = await atOnce(
    bench,
    "one key many times",
    [200],
    Array.from({ length: 8 }, () => once),
  );
  const odd = told.map(words).filter((it) => it !== null && it !== inProgress);
  found(bench, "what else is told of one key", odd.join(), "");
  found(bench, "the events of one key", await count(), before + 1);

  before = await count();
  const { sessionId } = spare["race of ends"];
  const ends = Array.from({ length: 8 }, () => ask(revoke, { sessionId }));
  await atOnce(bench, "one sign-in ended under many keys", [200], ends);
  found(bench, "the events of one sign-in", await count(), before + 1);

  for (const [name, isStored] of [
    ["crash event", false],
    ["crash commit", true],
  ] as const) {
    const dies = ask(revoke, { sessionId: spare[name].sessionId });
    before = await count();
    await strike(bench, "auth", name, dies, isStored ? committing(revoked) : inserted(revoked), isStored);
    await freed(bench);
    found(bench, name, await count(), before + Number(isStored));
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, dies, door), wanted);
      await databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    found(bench, `${name}, in the end`, await count(), before + Number(isStored));
    // Under another key it ends, whether or not it had.
    const again = await alone(bench, `${name}, under another key`, ask(revoke, { sessionId: spare[name].sessionId }));
    found(bench, `${name}, under another key`, content(again.native)?.version, 2);
  }
  await forget(bench);
}

/** A tool is the TypeScript's while its route is. */
export async function left(bench: Bench) {
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/auth/sessions/{id},auth:writes" });
  const ask = operator(bench);
  for (const [name, asked, relayed] of [
    ["a list", call(list, { limit: 1 }, ask), false],
    ["one sign-in", call(get, { sessionId: session.current }, ask), true],
  ] as const)
    expected(bench, `${name} that is left`, await same(bench.compare, name, 200, asked, { relayed }), null);
  for (const tool of changes) {
    const answers = await bench.compare.same(`${tool} that is left`, 200, asks(tool, ofNobody[tool], ask), {
      told,
      relayed: true,
    });
    expected(bench, `${tool} that is left`, answers, missing);
  }
  await bench.restart();
  await forget(bench);
}

/** An agent is known without the name of an account, which a sign-in is not. */
async function unread(bench: Bench, headers: Readonly<Record<string, string>>) {
  const named = async (from: string, name: string) => {
    for (const side of sides)
      await bench.databases
        .on(side, "auth")
        .query(`ALTER TABLE auth_identity_accounts RENAME COLUMN ${from} TO ${name}`);
  };
  await named("name", "name_away");
  for (const [tool, given] of [
    [list, {}],
    [get, { sessionId: session.current }],
  ] as const) {
    const its = `${tool} that fails`;
    expected(bench, its, await same(bench.compare, its, 200, call(tool, given, headers)), internal);
  }
  await named("name_away", "name");
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    if (when === during) await unread(bench, callers["agent that reads"]!);
    for (const [name, headers] of Object.entries(callers)) {
      const isAgentWithout = name === "agent without operations";
      const note = (its: string, answers: Answers, may: boolean) =>
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      for (const tool of when === during ? changes : ([revoke] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const may = isOperator && !isAgentWithout && name !== "agent that reads";
        note(its, await alike(bench, its, 200, asks(tool, ofNobody[tool], headers)), may);
      }
      const its = `${list} for the ${name} ${when}`;
      const may = isOperator && !isAgentWithout;
      const answers = await same(bench.compare, its, 200, call(list, { limit: 2 }, headers));
      note(its, answers, may);
      // Whose they are does not matter to who operates the platform.
      const one = `${get} for the ${name} ${when}`;
      const its2 = await same(bench.compare, one, 200, call(get, { sessionId: session["of a stranger"] }, headers));
      note(one, its2, may);
      if (may) expected(bench, one, its2, null);
    }
  });
  await forget(bench);
}

/** No log says who somebody is, where they are signed in or what proves it. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [
      ...fixture.secrets,
      ...minted,
      "Juniper",
      session.current,
      spare.moved.sessionId,
      "changed 1",
    ])
      compare.note(name, text.includes(secret) ? "holds what it must not" : null);
}
