import { randomUUID } from "node:crypto";
import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { forgotten, inForce, withdrawn } from "./channels-closures";
import { named, print, type Row } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { Answers, AskOf, Door } from "./compare";
import * as held from "./connector-pairing";
import { granted, oauth, paired, past, type Both } from "./connector-pairing";
import { one, takes } from "./connector-policy";
import { sides, type Side } from "./databases";
import { ago, hour, minute } from "./times";

const transport = "channels.connector-transport";
const launched = {
  leaseMs: 1_800_000,
  pollWindowSeconds: 60,
  maxOperationsPerClaim: 100,
  maxIngestBytes: 33_554_432,
  maxIngestRecords: 100_000,
};

const claims =
  (access: Both, connection: number | string, body: unknown = {}, more: Readonly<Record<string, string>> = {}): AskOf =>
  (side) => ({
    method: "POST",
    path: `${oauth}/connections/${typeof connection === "number" ? named(connection) : connection}/claim`,
    headers: { authorization: `Bearer ${access[side]}`, ...more },
    body,
  });

/** What both sides have stored: when a turn ends that is over differs, and is looked at where it ended. */
export async function alike(bench: Bench, when: string) {
  await held.alike(bench, when);
  await bench.compare.rows(
    `turns, ${when}`,
    (side: Side) => bench.databases.on(side, context),
    `SELECT (to_jsonb(turn) || CASE WHEN completed THEN '{"not_before":null}'::jsonb ELSE '{}' END)::text AS row
      FROM channel_connector_dispatch_windows turn ORDER BY connection_id`,
  );
}

type Stands = Readonly<{ state?: "active" | "inactive"; lease?: number; poll?: number; turn?: string }>;
/** It is let in, gets no work, and is told this. */
function told(bench: Bench, name: string, { native }: Answers, { state, lease, poll = 60, turn }: Stands) {
  const said = ["x-channel-connection-state", "x-channel-required-lease-ms", "x-channel-provider-window"].map(
    (header) => native.headers[header],
  );
  const right = [state, lease?.toString(), turn];
  bench.compare.note(name, `${said}` === `${right}` ? null : `says ${said}, not ${right}`);
  const body = { reservation: null, pollWindowSeconds: poll };
  bench.compare.note(name, JSON.stringify(native.json()) === JSON.stringify(body) ? null : `says ${native.text}`);
}
async function stands(bench: Bench, name: string, ask: AskOf, right: Stands, door: Door) {
  const whole = `${name}, ${door}`;
  told(bench, whole, await bench.compare.same(whole, 200, ask, { door }), right);
}
async function says(bench: Bench, name: string, status: number, code: string, ask: AskOf, door: Door) {
  const { native } = await bench.compare.same(`${name}, ${door}`, status, ask, { door });
  bench.compare.note(name, native.text === JSON.stringify({ code }) ? null : `says ${native.text}, not ${code}`);
}

/** Its access lasts for so long from now. */
const lasts = (bench: Bench, connection: number, milliseconds: number) =>
  granted(bench, connection, `access_expires_at = '${new Date(Date.now() + milliseconds).toISOString()}'::timestamptz`);

/** An extension that asks for nothing learns whether it is still let in, and is seen. */
export async function beats(bench: Bench) {
  const { compare } = bench;
  await withdrawn(bench, transport);
  await forgotten();
  for (const door of doors) {
    const { connection, client, access, refresh } = await paired(bench, door);
    for (const time of ["first", "second"])
      await stands(bench, `the ${time} claim`, claims(access, connection), { state: "active" }, door);
    await held.shows(bench, connection, "paired", door);
    for (const [body, name] of [
      ["{}", "text"],
      [" { } ", "space"],
      [`{}${" ".repeat(1_022)}`, "all the space there is"],
    ] as const)
      await stands(bench, `a claim with ${name}`, claims(access, connection, body), { state: "active" }, door);

    // Work lasts for half an hour, and the access has to for 30 seconds more.
    for (const [left, lease] of [
      [minute, 1_800_000],
      [30 * minute, 1_800_000],
      [32 * minute, undefined],
    ] as const) {
      await lasts(bench, connection, left);
      await stands(
        bench,
        `access for ${left / minute} minutes`,
        claims(access, connection),
        { state: "active", lease },
        door,
      );
    }
    const next = await held.given(bench, held.byRefresh(client, refresh), door);
    await says(bench, "access that was renewed", 401, "invalid-credential", claims(access, connection), door);
    await stands(bench, "the next access", claims(next.access, connection), { state: "active" }, door);

    // Somebody else's clock was ahead of this one.
    await everywhere(
      bench,
      `UPDATE channel_connector_liveness_authority SET last_seen_at = $2::timestamptz,
          heartbeat_due_at = $2::timestamptz + served_poll_window_seconds * interval '1 second' WHERE connection_id = $1`,
      [named(connection), ago(-hour)],
    );
    await stands(bench, "a claim before the last one", claims(next.access, connection), { state: "active" }, door);

    await held.goesOn(bench, connection, "paused");
    await lasts(bench, connection, minute);
    await stands(bench, "a claim in a pause", claims(next.access, connection), { state: "inactive" }, door);
    await held.goesOn(bench, connection, "disconnected");
    await says(bench, "a claim after the end", 401, "invalid-credential", claims(next.access, connection), door);
    await compare.same(`the pairing after the end, ${door}`, 200, bench.at(held.of(connection), "owner"), { door });
  }
  await alike(bench, "after every claim for nothing");
}

/** How often it comes and how long its access has to last is somebody's choice. */
export async function choices(bench: Bench) {
  for (const door of doors) {
    const { connection, access } = await paired(bench, door);
    const ask = claims(access, connection);
    for (const [value, poll, lease] of [
      [launched, 60, undefined],
      [{ ...launched, liveExportIntervalSeconds: 600 }, 60, undefined],
      [{ ...launched, pollWindowSeconds: 300, maxOperationsPerClaim: 1 }, 300, undefined],
      [{ ...launched, pollWindowSeconds: 3_600, leaseMs: 7_200_000 }, 3_600, 7_200_000],
      [{ ...launched, leaseMs: 60_000 }, 60, undefined],
    ] as const) {
      await inForce(bench, transport, value);
      await forgotten();
      await stands(bench, `a policy of ${JSON.stringify(value)}`, ask, { state: "active", poll, lease }, door);
    }
    for (const value of [
      { ...launched, pollWindowSeconds: 0 },
      { ...launched, pollWindowSeconds: 3_601 },
      { ...launched, pollWindowSeconds: "60" },
      { ...launched, leaseMs: 59_999 },
      { ...launched, leaseMs: 7_200_001 },
      { ...launched, maxOperationsPerClaim: 1_000_001 },
      { ...launched, maxIngestBytes: 1 },
      { ...launched, maxIngestRecords: 0 },
      { ...launched, liveExportIntervalSeconds: 59 },
      { ...launched, more: 1 },
      { leaseMs: 1_800_000 },
      [],
      null,
    ]) {
      await inForce(bench, transport, value);
      await forgotten();
      await says(bench, `a policy of ${JSON.stringify(value)}`, 503, "unavailable", ask, door);
    }
    await withdrawn(bench, transport);
    await forgotten();
    await stands(bench, "no policy", ask, { state: "active" }, door);
  }
  await alike(bench, "after every policy");
}

let works = 0;
const other = {
  channel_order_pull_operations: ["cop", "tcgplayer-order-pull", "pull_id", "copl"],
  channel_live_export_operations: ["cxp", "tcgplayer-live-export", "export_id", "cxpl"],
  channel_tracking_writeback_operations: ["ctw", "tcgplayer-tracking-writeback"],
} as const;
/** The extension has taken something else than listings. */
export async function takesOther({ databases }: Bench, table: keyof typeof other, connection: number, pairing: Both) {
  works += 1;
  const own = `f${String(works).padStart(39, "0")}`;
  const [word, kind, name, prefix] = other[table];
  const reservation = `res-other-${works}`;
  const row = {
    operation_id: `${word}_${own}`,
    connection_id: named(connection),
    operation_kind: kind,
    ...(name
      ? { [name]: `${prefix}_${own}`, schedule_generation: works }
      : {
          tenant_id: "tnt_identity",
          seller_account_id: accounts.owner,
          package_id: `package-${works}`,
          record_id: `record-${works}`,
          external_order_reference: `order-${works}`,
        }),
    payload: {},
    payload_digest: print("payload"),
    status: "in-flight",
    revision: 1,
    attempt_id: "try-1",
    claimant_kind: "connector",
    reservation_id: reservation,
    claimed_until: ago(-hour),
    enqueued_at: ago(hour),
  };
  for (const side of sides) await insert(databases.on(side, context), table, { claim_owner_id: pairing[side], ...row });
  return reservation;
}

const turn = (reservationId: string, nonce: string, phase: "begin" | "complete", cooldownMs?: number) => ({
  providerWindow: { reservationId, nonce, phase, ...(cooldownMs !== undefined && { cooldownMs }) },
});
const resting = `SELECT extract(epoch FROM not_before - clock_timestamp()) * 1000 AS left
  FROM channel_connector_dispatch_windows WHERE connection_id = $1 AND completed`;
/** The turn that ended is followed by this much time, on each side. */
export async function rests(bench: Bench, name: string, connection: number, cooldown: number) {
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, context).query<{ left: string }>(resting, [named(connection)]);
    const left = Number(rows[0]?.left);
    bench.compare.note(
      name,
      left > cooldown - 8_000 && left <= cooldown + 1_000 ? null : `${side} rests for ${left} ms`,
    );
  }
}
/** Whatever turn there was is long over. */
const over = (bench: Bench, connection: number) =>
  everywhere(bench, `UPDATE channel_connector_dispatch_windows SET not_before = ${past} WHERE connection_id = $1`, [
    named(connection),
  ]);

/** One pairing of a connection has a turn at a time, for what it has taken, and is paced after it. */
export async function turns(bench: Bench) {
  await withdrawn(bench, transport);
  await forgotten();
  for (const door of doors) {
    const { connection, pairing, access } = await paired(bench, door);
    const go = (name: string, body: unknown, has?: string) =>
      stands(bench, name, claims(access, connection, body), has === undefined ? {} : { turn: has }, door);
    const reservation = await takes(bench, connection, pairing, [...one(), ...one()]);
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    await go("an end before a turn", turn(reservation, first, "complete"));
    await go("a turn for what nobody took", turn("res-none", first, "begin"));
    await go("a turn", turn(reservation, first, "begin"), first);
    await go("the same turn", turn(reservation, first, "begin"));
    await go("another turn during it", turn(reservation, second, "begin"));
    await go("the end of another turn", turn(reservation, second, "complete"));
    await go("the end of a turn for something else", turn("res-none", first, "complete"));
    await go("the end of a turn", turn(reservation, first, "complete"), first);
    await rests(bench, "after a turn", connection, 10_000);
    await go("the same end", turn(reservation, first, "complete"));
    await go("a turn too soon", turn(reservation, second, "begin"));
    await over(bench, connection);
    await go("the turn that was", turn(reservation, first, "begin"));
    await go("the next turn", turn(reservation, second, "begin", 300_000), second);
    await go("the end of the next", turn(reservation, second, "complete"), second);
    await rests(bench, "what it began with", connection, 300_000);
    await over(bench, connection);
    await go("a third turn", turn(reservation, third, "begin", 20_000), third);
    await go("its end, which asks for more", turn(reservation, third, "complete", 600_000), third);
    await rests(bench, "what it ended with", connection, 600_000);
    await over(bench, connection);
    const late = randomUUID();
    await go("a turn nobody ends", turn(reservation, late, "begin", 600_000), late);
    await over(bench, connection);
    await go("an end that comes too late", turn(reservation, late, "complete"));

    for (const table of Object.keys(other) as (keyof typeof other)[]) {
      await over(bench, connection);
      const nonce = randomUUID();
      const its = await takesOther(bench, table, connection, pairing);
      await go(`a turn for ${table}`, turn(its, nonce, "begin"), nonce);
      await go(`its end for ${table}`, turn(its, nonce, "complete"), nonce);
    }
    for (const [name, change] of [
      ["what it had", { claimed_until: ago(minute) }],
      ["what the seller took", { claimant_kind: "manual" }],
      ["what another took", { claim_owner_id: "pair_another" }],
      ["what is of another connection", { connection_id: named(connection - 1) }],
    ] as const satisfies readonly (readonly [string, Row])[]) {
      await over(bench, connection);
      const its = await takes(bench, connection, pairing, one(), change);
      await go(`a turn for ${name}`, turn(its, randomUUID(), "begin"));
      // The part that it may still send is enough, and the first to end counts.
      const part = await takes(bench, connection, pairing, [
        { ...one()[0]!, operation: change },
        { ...one()[0]!, operation: { claimed_until: ago(-2 * hour) } },
        ...one(),
      ]);
      const nonce = randomUUID();
      await go(`a turn for more than ${name}`, turn(part, nonce, "begin"), nonce);
    }
    await held.goesOn(bench, connection, "paused");
    for (const phase of ["begin", "complete"] as const)
      await says(
        bench,
        `${phase} in a pause`,
        403,
        "authorization-refused",
        claims(access, connection, turn(reservation, randomUUID(), phase)),
        door,
      );
  }
  await alike(bench, "after every turn");
}

/** Access that is no good is told apart from everything else. */
export async function refusals(bench: Bench) {
  for (const door of doors) {
    const { connection, pairing, access, refresh } = await paired(bench, door);
    const reservation = await takes(bench, connection, pairing, one());
    const both = async (name: string, status: number, code: string, by: Both, to: number | string) => {
      await says(bench, name, status, code, claims(by, to), door);
      const begins = turn(reservation, randomUUID(), "begin");
      await says(bench, `${name}, for a turn`, status, code, claims(by, to, begins), door);
    };
    const no = (name: string, by: Both, to: number | string = connection) =>
      both(name, 401, "invalid-credential", by, to);
    for (const header of [undefined, "", "Bearer", "Bearer ", "bearer x", "Bearer a b", "Bearer a+b", "Basic abc"])
      for (const body of [{}, { maxOperations: 5 }, "{"])
        await says(
          bench,
          `the header ${header} with ${JSON.stringify(body)}`,
          401,
          "invalid-credential",
          {
            method: "POST",
            path: `${oauth}/connections/${named(connection)}/claim`,
            headers: header === undefined ? {} : { authorization: header },
            body,
          },
          door,
        );
    await no("access nobody has", { typescript: "cc_at_none", native: "cc_at_none" });
    await no("a refresh token", refresh);
    await no("another connection", access, connection - 1);
    await no("a connection nobody has", access, "none");
    const long = { typescript: "t".repeat(513), native: "t".repeat(513) };
    await both("a token that is too long", 400, "invalid-input", long, connection);
    await both("a connection of two words", 400, "invalid-input", access, "a%20b");
    await no("a connection with an accent", access, "%C3%A9");

    await held.belongs(bench, 1, "revoked");
    await both("who left", 403, "authorization-refused", access, connection);
    await held.belongs(bench, 1, "active");
    await everywhere(
      bench,
      "UPDATE channel_connector_liveness_authority SET live_pairing_id = 'another' WHERE connection_id = $1",
      [named(connection)],
    );
    for (const body of [{}, turn("res-none", randomUUID(), "begin")])
      await says(
        bench,
        "one that is not the last",
        403,
        "authorization-refused",
        claims(access, connection, body),
        door,
      );

    for (const change of [`access_expires_at = ${past}`, `expires_at = ${past}`, `revoked_at = ${past}`]) {
      const gone = await paired(bench, door);
      await granted(bench, gone.connection, change);
      await no(`after ${change.split(" ")[0]}`, gone.access, gone.connection);
      await held.shows(bench, gone.connection, change.startsWith("access") ? "paired" : "unpaired", door);
    }
    const lost = await paired(bench, door);
    await held.changed(bench, lost.connection, `grant_id = 'another-${lost.connection}'`);
    await no("a pairing with another grant", lost.access, lost.connection);
    const left = await paired(bench, door);
    await held.coded(bench, left.connection, door);
    await no("a pairing that was replaced", left.access, left.connection);
  }
  await held.forgotten(bench);
  await alike(bench, "after every claim that was refused");
}

/** What cannot be read is never told as access that is no good. */
export async function unanswered(bench: Bench) {
  const { databases } = bench;
  for (const door of doors) {
    const { connection, pairing, access } = await paired(bench, door);
    const reservation = await takes(bench, connection, pairing, one());
    const begins = () => turn(reservation, randomUUID(), "begin");
    for (const [name, table, body] of [
      ["auth", "auth_connector_grants", {}],
      [context, "channel_connector_pairings", {}],
      [context, "channel_connector_liveness_authority", {}],
      [context, "channel_connector_dispatch_windows", begins()],
      [context, "channel_order_pull_operations", begins()],
    ] as const) {
      await forgotten();
      await held.away(bench, name, table, () =>
        says(bench, `a claim without ${table}`, 503, "unavailable", claims(access, connection, body), door),
      );
    }
    // The TypeScript API goes on with the policy it has read, so it is asked without something else.
    if (door === "front")
      for (const [side, name, table] of [
        ["native", context, "platform_policy_documents"],
        ["typescript", "auth", "auth_connector_grants"],
      ] as const)
        await held.away(bench, name, table, async () => {
          const ask = claims(access, connection);
          await bench.compare.alone(
            `a claim without ${table}`,
            side,
            typeof ask === "function" ? ask(side) : ask,
            door,
            503,
          );
        });
    await forgotten();
    const undo = await Promise.all(
      sides.map((side) =>
        trap(databases.on(side, context), true, {
          table: "channel_connector_audit",
          on: "BEFORE INSERT ON channel_connector_audit",
          when: "true",
        }),
      ),
    );
    await says(bench, "a claim without a note", 503, "unavailable", claims(access, connection), door);
    for (const drop of undo) await drop();
    await stands(bench, "a claim after all", claims(access, connection), { state: "active" }, door);
  }
  await alike(bench, "after every claim that had no answer");
}

/** A claim that may take work goes on as it came, and so does one nobody knows. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  const { connection, access } = await paired(bench);
  const nonce = randomUUID();
  const cases: readonly (readonly [name: string, status: number, body: unknown, headers?: Record<string, string>])[] = [
    ["one that takes nothing", 200, { maxOperations: 0 }],
    ["one of what it can do", 200, { maxOperations: 0, capabilities: [] }],
    ["one that says its protocol", 200, { maxOperations: 0 }, { "x-channel-dispatch-protocol": "1" }],
    ["one for nothing that says its protocol", 200, {}, { "x-channel-dispatch-protocol": "1" }],
    ["one that says who signed in", 400, {}, { "x-channel-seller-sign-in": "nobody" }],
    ["one of more than there is", 400, { more: 1 }],
    ["a list", 400, []],
    ["half of JSON", 400, "{"],
    ["a turn without a phase", 400, { providerWindow: { reservationId: "r", nonce } }],
    ["a turn and more", 400, { ...turn("r", nonce, "begin"), maxOperations: 1 }],
    ["a turn of a trial", 400, turn("cor_canary_1", nonce, "begin")],
    ["a turn that rests too short", 400, turn("r", nonce, "begin", 9_999)],
  ];
  for (const [name, status, body, headers] of cases)
    await compare.same(name, status, claims(access, connection, body, headers), { relayed: true });
}
