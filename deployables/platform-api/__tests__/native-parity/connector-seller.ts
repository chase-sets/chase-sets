import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { append, stream } from "./channels-manual";
import { named } from "./channels-words";
import { align, doors, everywhere } from "./channels-writes";
import type { Door } from "./compare";
import { sides } from "./databases";
import * as held from "./connector-pairing";
import { alike, coded, connected, given, granted, paired, past, refuses, registered, shows } from "./connector-pairing";

/** Each step of a pairing at either host: up to one at the first and the rest at the other, or by turns. */
export async function ways(bench: Bench) {
  const steps = 11;
  const all: ((step: number) => Door)[] = [];
  for (const n of [0, 1]) {
    for (let from = 0; from < steps; from += 1) all.push((step) => doors[(Number(step >= from) + n) % 2]!);
    all.push((step) => doors[(step + n) % 2]!);
  }
  for (const [n, way] of all.entries()) {
    let step = 0;
    const door = () => way(step++);
    const connection = await connected(bench);
    const client = await registered(bench, door());
    const { pairing } = await coded(bench, connection, door());
    await shows(bench, connection, "code", door());
    const code = await held.authorized(bench, client, door());
    await shows(bench, connection, "paired", door());
    const first = await given(bench, held.byCode(client, code), door());
    const second = await given(bench, held.byRefresh(client, first.refresh), door());
    const third = await given(bench, held.byRefresh(client, second.refresh), door());
    await shows(bench, connection, "paired", door());
    const end = n % 2 ? held.revoking(third.access) : held.unpairing(bench, connection, pairing, 2);
    await bench.compare.same("the end of a pairing", 200, end, { door: door() });
    await shows(bench, connection, "unpaired", door());
  }
  await alike(bench, "after every way");
}

/** Every state a pairing may be in, and which of them end when somebody looks. */
export async function looks(bench: Bench) {
  const { compare, at } = bench;
  for (const door of doors) {
    await shows(bench, await connected(bench), "unpaired", door);

    const late = await connected(bench);
    await coded(bench, late);
    await held.changed(bench, late, `code_expires_at = ${past}`);
    await shows(bench, late, "expired", door);
    await shows(bench, late, "unpaired", door);

    const { connection } = await paired(bench, door);
    await everywhere(
      bench,
      `UPDATE channel_connector_liveness_authority SET last_seen_at = $2::timestamptz, served_poll_window_seconds = 60,
          served_policy_identity = $3, heartbeat_due_at = $2::timestamptz + interval '60 seconds', heartbeat_revision = heartbeat_revision + 1
        WHERE connection_id = $1`,
      [named(connection), "2026-12-01T10:00:00.123456Z", held.hashed("policy")],
    );
    await shows(bench, connection, "paired", door);

    const paused = await paired(bench, door);
    await held.goesOn(bench, paused.connection, "paused");
    await shows(bench, paused.connection, "paired", door);
    const ended = await paired(bench, door);
    await held.goesOn(bench, ended.connection, "disconnected");
    await shows(bench, ended.connection, "unpaired", door);

    for (const change of [
      `expires_at = ${past}`,
      `revoked_at = ${past}`,
      "user_id = 'another'",
      `account_id = '${accounts.stranger}'`,
      "pairing_id = pairing_id || '_another'",
    ]) {
      const over = await paired(bench, door);
      await granted(bench, over.connection, change);
      await shows(bench, over.connection, "unpaired", door);
    }

    const left = await paired(bench, door);
    await held.changed(bench, left.connection, `user_id = '${id("usr", 7)}'`);
    await granted(bench, left.connection, `user_id = '${id("usr", 7)}'`);
    await held.belongs(bench, 7, "revoked");
    const answers = await shows(bench, left.connection, "paired", door);
    const isActive = answers.native.json<held.Pairing>().grantorActive;
    compare.note("who paired it and left", isActive === false ? null : `is ${isActive}`);
    await held.belongs(bench, 7, "active");
  }

  const theirs = 6_999;
  const first = {
    connectionId: named(theirs),
    accountId: accounts.stranger,
    providerKey: "tcgplayer",
    environment: "production",
    createdAt: "2026-06-01T12:00:00.000Z",
  };
  for (const side of sides) await append(bench, side, stream(theirs), [["channels.connection.connected", first]]);
  await align(bench);
  for (const door of doors)
    for (const connection of ["nobody", theirs, "a%20b", encodeURIComponent("\u00e9/"), "%zz"])
      for (const [more, body] of [
        ["", undefined],
        ["/code", {}],
        ["/unpair", { pairingId: "p", revision: 1 }],
      ] as const) {
        const ask = at(held.of(connection, more), "owner", body && { method: "POST", body });
        const isRefused = connection === "a%20b";
        await refuses(
          bench,
          `${more || "a look"} at ${connection}`,
          isRefused ? 400 : 404,
          isRefused ? "invalid-request" : "connection-not-found",
          ask,
          door,
          // A path that can't be decoded goes to the TypeScript API as it came.
          connection === "%zz" || undefined,
        );
      }
  await alike(bench, "after every look");
}

/** A code ends what was there, unless it is asked to leave an extension that works. */
export async function codes(bench: Bench) {
  const { at } = bench;
  const keeping = { keepPaired: true };
  const ask = (connection: number, body: unknown = {}, caller: CallerName = "owner") =>
    at(held.of(connection, "/code"), caller, { method: "POST", body });
  const forbidden = "authorization-refused";
  for (const door of doors) {
    const connection = await connected(bench);
    await coded(bench, connection, door);
    await coded(bench, connection, door);
    await coded(bench, connection, door, { body: keeping });
    await coded(bench, connection, door, { caller: "manager" });

    const works = await paired(bench, door);
    await refuses(bench, "a code beside one that works", 409, "conflict", ask(works.connection, keeping), door);
    await shows(bench, works.connection, "paired", door);
    await held.belongs(bench, 1, "revoked");
    await coded(bench, works.connection, door, { body: keeping, caller: "manager" });
    await held.belongs(bench, 1, "active");
    await refuses(bench, "the access there was", 400, "invalid-credential", held.revoking(works.access), door);

    const again = await paired(bench, door);
    await coded(bench, again.connection, door);
    const over = await paired(bench, door);
    await granted(bench, over.connection, `expires_at = ${past}`);
    await coded(bench, over.connection, door, { body: keeping });

    for (const then of [[], ["activated", "disconnected"]]) {
      const not = await connected(bench, then);
      await refuses(bench, `a code after ${then.at(-1)}`, 403, forbidden, ask(not), door);
    }
    await coded(bench, await connected(bench, ["activated", "paused"]), door);
  }

  const closes = await connected(bench);
  const sql = "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id, closed_at) VALUES ($1, now())";
  await everywhere(bench, sql, [accounts.owner]);
  for (const door of doors) await refuses(bench, "a code of an account that closes", 403, forbidden, ask(closes), door);
  await everywhere(bench, "DELETE FROM channel_tcgplayer_seller_binding_accounts");
  for (const body of [{ keepPaired: false }, { keepPaired: null }, { keepPaired: 1 }, { more: 1 }, [], "null", 5])
    await refuses(bench, `a code with ${JSON.stringify(body)}`, 400, "invalid-request", ask(closes, body));
  await coded(bench, closes, "front", { body: `{}${" ".repeat(8_190)}` });
  await alike(bench, "after every code");
}

/** The seller's browser goes back with a code only while exactly one pairing waits. */
export async function returns(bench: Bench) {
  await held.forgotten(bench);
  const client = await registered(bench);
  for (const door of doors) {
    const back = async (name: string, why: string, caller: CallerName = "owner") => {
      const { native } = await bench.compare.same(`${name}, ${door}`, 302, held.asks(bench, client, caller), { door });
      const said = held.saidBack(native, "error_description");
      bench.compare.note(name, said === why ? null : `says ${said}, not ${why}`);
    };
    await back("a browser before there is a code", "pairing_code_missing");
    await coded(bench, await connected(bench));
    await back("somebody else's browser", "pairing_code_missing", "manager");
    await back("another account's browser", "pairing_code_missing", "stranger");
    await back("a browser of nobody", "authorization_refused", "nobody");
    await back("a browser of a viewer", "authorization_refused", "viewer");
    const second = await connected(bench);
    await coded(bench, second);
    await back("a browser between two codes", "pairing_code_ambiguous");
    await held.changed(bench, second, `code_expires_at = ${past}`);
    await given(bench, held.byCode(client, await held.authorized(bench, client, door)), door);
    await back("a browser with a code that ran out", "pairing_code_missing");
    await held.forgotten(bench);

    const gone = await connected(bench);
    await coded(bench, gone);
    await held.goesOn(bench, gone, "disconnected");
    await back("a browser for a connection that ended", "pairing_code_missing");
    await held.forgotten(bench);

    // Whoever first proves an address ends what was given to the one who had the account until then.
    await coded(bench, await connected(bench));
    for (const side of sides)
      await insert(bench.databases.on(side, "auth"), "auth_first_contact_proofs", {
        user_id: id("usr", 1),
        ended_earlier: true,
        proven_at: "2098-01-01T00:00:00Z",
      });
    await back("a browser that signed in before the proof", "pairing_code_missing");
    await held.inAuth(bench, "DELETE FROM auth_first_contact_proofs");
    // Its code had its one grant.
    await back("that browser without the proof", "pairing_code_missing");
    await held.forgotten(bench);
    await coded(bench, await connected(bench));
    await held.authorized(bench, client, door);

    // The operators' extension.
    const theirs = await registered(bench, door, { redirect_uri: held.homes[1] });
    await coded(bench, await connected(bench));
    const more = { redirect_uri: held.homes[1], state: "~" };
    const from = (whose: held.Both, state: string) => held.asks(bench, whose, "owner", { ...more, state });
    await refuses(bench, "a browser of the other extension", 400, "invalid-request", from(client, "~"), door);
    await refuses(bench, "a browser that says no state", 400, "invalid-request", from(theirs, ""), door);
    await bench.compare.same("a browser of the operators", 302, from(theirs, "~"), { door, place: held.place });
  }
  await alike(bench, "after every browser");
}

/** The seller ends the pairing they see, and no other. */
export async function unpaired(bench: Bench) {
  const { compare, at } = bench;
  for (const door of doors) {
    const { connection, pairing } = await paired(bench, door);
    const end = (whose: held.Both, revision: number, of = connection) => held.unpairing(bench, of, whose, revision);
    for (const revision of [1, 3])
      await refuses(bench, `revision ${revision}`, 409, "conflict", end(pairing, revision), door);
    const none = { typescript: "pair_none", native: "pair_none" };
    await refuses(bench, "another pairing", 409, "conflict", end(none, 2), door);
    await shows(bench, connection, "paired", door);
    await compare.same("an end", 200, end(pairing, 2), { door });
    // What ended before has ended, whatever revision is named.
    await compare.same("the same end", 200, end(pairing, 9), { door });

    const waiting = await connected(bench);
    const first = await coded(bench, waiting, door);
    const second = await coded(bench, waiting, door);
    await refuses(bench, "the pairing before", 409, "conflict", end(first.pairing, 1, waiting), door);
    await compare.same("a code that is taken back", 200, end(second.pairing, 1, waiting), { door });
    for (const [name, body] of [
      ["nothing", {}],
      ["no revision", { pairingId: "p" }],
      ["a revision in words", { pairingId: "p", revision: "1" }],
      ["no pairing", { revision: 1 }],
      ["a pairing by number", { pairingId: 5, revision: 1 }],
      ["revision 0", { pairingId: "p", revision: 0 }],
      ["revision 1.5", { pairingId: "p", revision: 1.5 }],
      ["revision -1", { pairingId: "p", revision: -1 }],
      ["revision 2^53", '{"pairingId":"p","revision":9007199254740992}'],
      ["more", { pairingId: "p", revision: 1, more: 1 }],
    ] as const) {
      const ask = at(held.of(waiting, "/unpair"), "owner", { method: "POST", body });
      await refuses(bench, `an end with ${name}`, 400, "invalid-request", ask, door);
    }
  }
  await alike(bench, "after every end of the seller's");
}
