import type { Bench } from "./bench";
import { insert } from "./callers";
import { operation } from "./channels-listings";
import { stream } from "./channels-manual";
import { named } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import type { AskOf, Door } from "./compare";
import * as held from "./connector-pairing";
import {
  alike,
  byCode,
  byRefresh,
  changed,
  coded,
  connected,
  given,
  granted,
  homes,
  paired,
  past,
  refuses,
  registered,
  revoking,
  shows,
} from "./connector-pairing";
import { sides, type Side } from "./databases";
import * as blocked from "./identity-attempts";
import { ago, hour, minute } from "./times";

const both = (text: string): held.Both => ({ typescript: text, native: text });
const no = (bench: Bench, name: string, ask: AskOf, door: Door) =>
  refuses(bench, name, 400, "invalid-credential", ask, door);

/** A code is good once, for the extension that asked, and for as long as its pairing is. */
export async function exchanges(bench: Bench) {
  await held.forgotten(bench);
  for (const door of doors) {
    const connection = await connected(bench);
    const [client, other] = [await registered(bench), await registered(bench)];
    await coded(bench, connection);
    const code = await held.authorized(bench, client);
    await no(bench, "a code of another extension", byCode(other, code), door);
    await no(bench, "a code nobody gave", byCode(client, both("cc_code_none")), door);
    await no(bench, "a code with another proof", byCode(client, code, { code_verifier: "v".repeat(43) }), door);
    await no(bench, "a code from elsewhere", byCode(client, code, { redirect_uri: homes[1] }), door);
    await no(bench, "a code as a token", byRefresh(client, code), door);
    const { access, refresh } = await given(bench, byCode(client, code), door);
    await no(bench, "a code once more", byCode(client, code), door);
    await no(bench, "access as a refresh", byRefresh(client, access), door);
    await given(bench, byRefresh(client, refresh), door);

    for (const [name, change] of [
      ["a code that ran out", `code_expires_at = ${past}`],
      ["a code of a grant that ran out", `expires_at = ${past}`],
      ["a code of a grant that ended", `revoked_at = ${past}`],
    ] as const) {
      const late = await connected(bench);
      await coded(bench, late);
      const its = await held.authorized(bench, client);
      await granted(bench, late, change);
      await no(bench, name, byCode(client, its), door);
    }

    // The code is used up all the same.
    const ended = await connected(bench);
    await coded(bench, ended);
    const last = await held.authorized(bench, client);
    await held.goesOn(bench, ended, "disconnected");
    await no(bench, "a code of a connection that ended", byCode(client, last), door);
    await no(bench, "that code again", byCode(client, last), door);
    await held.spared(bench, "a code of a connection that ended", ended, door);
    await shows(bench, ended, "unpaired", door);
  }
  await alike(bench, "after every exchange");
}

/** A refresh token is good once, and only while its pairing is. */
export async function renewals(bench: Bench) {
  for (const door of doors) {
    const { connection, client, access, refresh } = await paired(bench, door);
    await no(bench, "a refresh of another extension", byRefresh(await registered(bench), refresh), door);
    await granted(bench, connection, `access_expires_at = ${past}`);
    const next = await given(bench, byRefresh(client, refresh), door);
    await no(bench, "a refresh once more", byRefresh(client, refresh), door);
    await no(bench, "the access before it", revoking(access), door);
    await granted(bench, connection, `expires_at = ${past}`);
    await no(bench, "a refresh that ran out", byRefresh(client, next.refresh), door);
    await shows(bench, connection, "unpaired", door);

    const replaced = await paired(bench, door);
    await coded(bench, replaced.connection, door);
    await no(bench, "a refresh of a pairing that was replaced", byRefresh(replaced.client, replaced.refresh), door);
    await held.forgotten(bench);

    // Its pairing has another grant, which Auth does not know of.
    const lost = await paired(bench, door);
    await changed(bench, lost.connection, `grant_id = 'another-${lost.connection}'`);
    await no(bench, "a refresh of a pairing with another grant", byRefresh(lost.client, lost.refresh), door);
    await held.spared(bench, "a refresh of a pairing with another grant", lost.connection, door);

    // Whoever paired it may leave the account. What it may do then is asked elsewhere.
    const left = await paired(bench, door);
    await held.belongs(bench, 1, "revoked");
    await given(bench, byRefresh(left.client, left.refresh), door);
    await held.belongs(bench, 1, "active");

    const paused = await paired(bench, door);
    await held.goesOn(bench, paused.connection, "paused");
    await given(bench, byRefresh(paused.client, paused.refresh), door);
  }
  await alike(bench, "after every refresh");
}

let operations = 3_000;
/** What waited for the seller to sign in at the channel is tried again: more of it after a pairing than after a refresh. */
export async function recovered(bench: Bench) {
  const { compare, databases } = bench;
  const flying = {
    status: "in-flight",
    attempt_id: "try-1",
    claimed_until: ago(-hour),
    attempt_count: 1,
    claimant_kind: "connector",
    claim_owner_id: "extension",
  };
  const waits = async (connection: number) => {
    const rows = [
      ...["staged-session", "staged-signIn", "staged-other", null].flatMap((code) => [
        { last_rejection_code: code },
        { ...flying, reservation_id: "res-2", last_rejection_code: code },
      ]),
      { ...flying, reservation_id: "res-1" },
      {
        last_rejection_code: "staged-session",
        staged_hold_count: 3,
        staged_hold_revision: 1,
        staged_hold_at: ago(minute),
      },
    ].map((change) => operation((operations += 1), { connection_id: named(connection), ...change }));
    for (const side of sides)
      for (const row of rows) await insert(databases.on(side, context), "channel_outbound_operations", row);
  };
  const stand = async (when: string) => {
    const count = await compare.rows(
      `what waited, ${when}`,
      (side: Side) => databases.on(side, context),
      "SELECT to_jsonb(row)::text AS row FROM channel_outbound_operations row ORDER BY operation_id",
    );
    compare.note(`what waited, ${when}`, count === 10 ? null : `is ${count}`);
    await everywhere(bench, "DELETE FROM channel_outbound_operations");
  };
  for (const door of doors) {
    const connection = await connected(bench);
    const client = await registered(bench);
    await coded(bench, connection);
    const code = await held.authorized(bench, client);
    await waits(connection);
    const { refresh } = await given(bench, byCode(client, code), door);
    await stand("after a code");
    await waits(connection);
    await given(bench, byRefresh(client, refresh), door);
    await stand("after a refresh");
    const { rows } = await databases.on("native", context).query<{
      said: string;
    }>("SELECT session_recovered_reservations::text AS said FROM channel_connector_pairings WHERE connection_id = $1", [named(connection)]);
    compare.note("the reservations that were under way", rows[0]?.said === "{res-1,res-2}" ? null : `${rows[0]?.said}`);
  }

  // Another refresh with the same token is done while this one waits for the connection, and work is held after that.
  const { connection, client, refresh } = await paired(bench);
  const row = operation((operations += 1), { connection_id: named(connection), last_rejection_code: "staged-session" });
  await blocked.blocking(
    bench,
    (db) => db.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(connection)]),
    async (release) => {
      const late = no(bench, "a refresh that comes too late", byRefresh(client, refresh), "front");
      await blocked.waiting(bench, context);
      await granted(bench, connection, "revision = revision + 1, refresh_hash = repeat('0', 64)");
      for (const side of sides) await insert(databases.on(side, context), "channel_outbound_operations", row);
      await release();
      await late;
    },
    context,
  );
  for (const side of sides) {
    const { rows } = await databases.on(side, context).query<{
      code: string;
    }>("SELECT last_rejection_code AS code FROM channel_outbound_operations");
    const codes = rows.map(({ code }) => code).join();
    compare.note(`what was held since, in ${side}`, codes === "staged-session" ? null : `is ${codes}`);
  }
  await everywhere(bench, "DELETE FROM channel_outbound_operations");
  await shows(bench, connection, "paired");
  await alike(bench, "after what waited");
}

/** An extension deletes its access when it reads that this is no good, so that is told of none that is. */
export async function revocations(bench: Bench) {
  const { compare } = bench;
  for (const door of doors) {
    const { connection, client, access, refresh } = await paired(bench, door);
    for (const text of ["cc_at_", "cc_at_none", "x", `ucp_at_${"0".repeat(36)}`])
      await no(bench, `the access ${text}`, revoking(both(text)), door);
    await no(bench, "a refresh token", revoking(refresh), door);
    const now = await given(bench, byRefresh(client, refresh), door);
    await no(bench, "the access before", revoking(access), door);
    await shows(bench, connection, "paired", door);
    await compare.same("access that is given up", 200, revoking(now.access), { door });
    await no(bench, "access given up twice", revoking(now.access), door);
    await no(bench, "its refresh", byRefresh(client, now.refresh), door);
    await shows(bench, connection, "unpaired", door);

    for (const change of [`expires_at = ${past}`, `revoked_at = ${past}`]) {
      const over = await paired(bench, door);
      await granted(bench, over.connection, change);
      await no(bench, `access after ${change.split(" ")[0]}`, revoking(over.access), door);
    }
    // Access that has expired is enough to end the pairing with.
    const late = await paired(bench, door);
    await granted(bench, late.connection, `access_expires_at = ${past}`);
    await no(bench, "the refresh token of expired access", revoking(late.refresh), door);
    await compare.same("access that has expired", 200, revoking(late.access), { door });
    await no(bench, "expired access twice", revoking(late.access), door);
    await shows(bench, late.connection, "unpaired", door);
    // It may still give up what nobody can use any more.
    const ended = await paired(bench, door);
    await held.goesOn(bench, ended.connection, "disconnected");
    await compare.same("access to a connection that ended", 200, revoking(ended.access), { door });

    const lost = await paired(bench, door);
    await changed(bench, lost.connection, `grant_id = 'another-${lost.connection}'`);
    await no(bench, "access of a pairing with another grant", revoking(lost.access), door);
  }
  await alike(bench, "after every access that was given up");
}
