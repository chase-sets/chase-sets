import { atOnce, type Bench } from "./bench";
import { shelves } from "./ebay-setups-seed";
import { change } from "./channels-closures";
import { refuses, settled } from "./channels-ends";
import { alike } from "./channels-panel";
import { all, one } from "./channels-reads";
import { align, context, crowd, dies, doors, everywhere, leaves, stored as events } from "./channels-writes";
import { until } from "./collections-failures";
import { send, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { connectionOf, live, settings as usual, type Name } from "./ebay-connections-subject";
import { briefly, grant, grantsAsked, meanwhile, sellerTokens } from "./ebay-grants";
import { ebaySettings, type EbaySettings } from "./ebay-notices";
import { deaths, times } from "./writes";

const providers = `${all}/providers`;
const here = JSON.stringify({ storageLocationIds: [shelves.main] });
const [noCredential, noProvider] = ["credential-not-current", "provider-setup-not-registered"];

/**
 * Both sides have asked eBay this many times, for the same things. Whoever came by the back door was answered by the
 * TypeScript API on both, so it has asked twice as often and the host not at all.
 */
function askedAlike({ compare }: Bench, name: string, right: number, by: Door = "front") {
  const [typescript, native] = [grantsAsked("typescript"), grantsAsked("native")];
  const counts = by === "front" ? [right, right] : [2 * right, 0];
  const isSame = typescript.length === counts[0] && native.length === counts[1];
  const asks = new Set([...typescript, ...native]);
  compare.note(
    `${name}, asked of eBay`,
    isSame && asks.size === Math.min(right, 1) ? null : `${typescript.length} and ${native.length}, not ${counts}`,
  );
}

/** Ends it, and has eBay asked this often to end what its seller allowed, by who answered at the door it ended at. */
async function ended(
  bench: Bench,
  name: Name,
  asks: number,
  { door = "front", by = door, stored = 1 }: Readonly<{ door?: Door; by?: Door; stored?: number }> = {},
) {
  await settled(bench, `the end of ${name}`, connectionOf(name), "disconnect", { door, events: stored });
  askedAlike(bench, `the end of ${name}`, asks, by);
}

/** The channels there are, eBay among them where both sides have its settings. */
export async function channels({ compare, at }: Bench) {
  for (const door of doors) {
    const { native } = await compare.same("the channels there are", 200, at(providers, "owner"), { door });
    compare.note("the channels there are", native.text.includes('"ebay"') ? null : native.text);
  }
}

/** Only the choice of a setup has one begin to sell. */
export async function begins(bench: Bench) {
  grant();
  const before = await events(bench);
  const over = "invalid-transition";
  for (const [name, of, code, status] of [
    ["one that is set up", connectionOf("pending"), noCredential, 409],
    ["one at real sellers' eBay", live.pending, noProvider, 409],
    ["one that sells", connectionOf("selling"), noCredential, 409],
    ["one that is paused", connectionOf("paused"), over, 409],
    ["one that ended", connectionOf("disconnected"), "connection-disconnected", 409],
    ["somebody else's", connectionOf("foreign"), "connection-not-found", 404],
  ] as const)
    await refuses(bench, name, of, "activate", code, status, here);
  const pending = connectionOf("pending");
  for (const body of [undefined, "{}", `${here.slice(0, -1)},"credentialReference":"a"}`])
    await refuses(bench, `a body ${body}`, pending, "activate", "invalid-request", 400, body);
  bench.compare.note("what was refused", (await events(bench)) === before ? null : "was stored");
  askedAlike(bench, "what was refused", 0);
}

/** One that is paused sells again while all it rests on is as it was. */
export async function resumes(bench: Bench) {
  const { compare, at } = bench;
  grant();
  const changed = "binding-not-current";
  const before = await events(bench);
  for (const [name, code] of [
    ["without-setup", "required-policy-incomplete"],
    ["damaged", noCredential],
    ["without-credential", noCredential],
    ["elsewhere", noCredential],
    [`${briefly}resting`, noCredential],
    ["unnamed", noCredential],
    ["put-away", changed],
    ["changed", changed],
    ["of-another", changed],
    ["unread", changed],
    ["selling", "invalid-transition"],
    ["pending", "invalid-transition"],
    ["disconnected", "connection-disconnected"],
  ] as const)
    await refuses(bench, `${name} that is to sell again`, connectionOf(name), "resume", code, 409);
  await refuses(bench, "one at real sellers' eBay that is to sell again", live.resting, "resume", noProvider, 409);
  await refuses(bench, "a torn one", connectionOf("torn"), "resume", "invalid-request", 400);
  await refuses(bench, "somebody else's", connectionOf("foreign"), "resume", "connection-not-found", 404);
  compare.note("what was refused", (await events(bench)) === before ? null : "was stored");
  for (const [name, door] of [
    ["resting", "front"],
    ["second", "back"],
    // The choice as it is kept counts, whichever of them it is.
    ["another-setup", "front"],
    ["as-changed", "front"],
  ] as const) {
    await settled(bench, `${name} that sells again`, connectionOf(name), "resume", { door });
    await refuses(bench, `${name} that sells already`, connectionOf(name), "resume", "invalid-transition", 409);
    await compare.same(`${name} as it is read`, 200, at(one(connectionOf(name)), "owner"));
  }
  await align(bench);
  askedAlike(bench, "one that sells again", 0);
}

/**
 * It names the credential of another connection of this seller, which the other side takes for its own. Only that side
 * has an event of it, so what is stored has been compared before.
 */
export async function misnamed(bench: Bench) {
  const { compare } = bench;
  grant();
  const resume = change(bench, connectionOf("misnamed"), "resume");
  await compare.alone("one that names another's credential", "typescript", resume, "front", 200);
  await compare.alone("one that names another's credential", "native", resume, "front", 409);
  askedAlike(bench, "one that names another's credential", 0);
}

/** One ends with all that was kept for it, once, and what is kept for others stays. */
export async function ends(bench: Bench) {
  const { compare, at } = bench;
  for (const [n, name] of (["pending", "selling", "paused", "full"] as const).entries()) {
    grant();
    const [first, second] = n % 2 ? (["back", "front"] as const) : doors;
    await ended(bench, name, 1, { door: first });
    for (const door of [second, first]) await ended(bench, name, 1, { door, by: first, stored: 0 });
    await compare.same(`${name}, as it is read`, 200, at(one(connectionOf(name)), "owner"));
    await align(bench);
  }
  grant();
  await ended(bench, "disconnected", 0, { stored: 0 });
  await refuses(bench, "one that ended", connectionOf("full"), "resume", "connection-disconnected", 409);
  await refuses(
    bench,
    "the end of somebody else's",
    connectionOf("foreign"),
    "disconnect",
    "connection-not-found",
    404,
  );
  askedAlike(bench, "the end of somebody else's", 0);
}

/** Whatever eBay answers, and whether it can be asked at all, the connection has ended. */
export async function answers(bench: Bench) {
  const errors = { body: { error: "invalid_grant" } };
  for (const [name, asks, told] of [
    ["refused", 1, [{ status: 400, ...errors }]],
    ["unknown", 1, [{ status: 401, ...errors }]],
    ["busy", 3, [{ status: 429 }]],
    ["patient", 2, [{ status: 503 }, { status: 200 }]],
    ["broken", 3, [{ status: 500, body: "broken" }]],
    ["odd", 1, [{ status: 204 }]],
    ["moved", 1, [{ status: 302 }]],
    // Longer than either side waits.
    ["silent", 1, [{ status: 200, after: 11_000 }]],
    ["over", 0, []],
    ["damaged-end", 0, []],
    ["elsewhere-end", 0, []],
  ] as const) {
    grant(told.length ? { [name]: { ends: told } } : {});
    await ended(bench, name, asks);
    await align(bench);
  }
  grant();
  const gone = connectionOf("gone-end");
  for (const door of doors)
    await bench.compare.same("one without its credential", 500, change(bench, gone, "disconnect"), { door });
  await align(bench);
  askedAlike(bench, "one without its credential", 0);
}

const leases = "channels_ebay_account_deletion_leases";
const leased = async ({ databases }: Bench, side: Side) => {
  const { rows } = await databases
    .on(side, context)
    .query<{ count: string }>(`SELECT count(*) FROM ${leases} WHERE expires_at > now() + interval '5 seconds'`);
  return Number(rows[0]!.count);
};

/** Nobody signs in as this seller while eBay is asked, and eBay is not asked of one who is back. */
export async function meetings(bench: Bench) {
  const { compare, databases } = bench;
  grant();
  const during = new Map<Side, readonly [held: number, at: string]>();
  meanwhile(async (side) => void during.set(side, [await leased(bench, side), new Date().toISOString()]));
  await ended(bench, "watched", 1);
  meanwhile();
  for (const side of sides) {
    const [held, at] = during.get(side)!;
    compare.note(`whoever signs in on ${side} while eBay is asked`, held === 1 ? null : `finds ${held} leases`);
    const { rows } = await databases.on(side, context).query<{
      later: boolean;
    }>("SELECT disconnected_at >= $2 AS later FROM channels_ebay_disconnect_records WHERE connection_id = $1", [connectionOf("watched"), at]);
    compare.note(`the record on ${side}`, rows[0]?.later ? null : "is not of when eBay was asked");
  }

  for (const [name, until, asks] of [
    ["leased", "1 hour", 0],
    ["leased-before", "-1 second", 1],
  ] as const) {
    grant();
    await everywhere(
      bench,
      `INSERT INTO ${leases} (lease_key, holder_id, expires_at)
        SELECT 'ebay-revocation:' || binding_id, 'somebody', now() + $2::interval
        FROM channels_ebay_seller_bindings WHERE current_connection_id = $1`,
      [connectionOf(name), until],
    );
    await ended(bench, name, asks);
    await compare.rows(
      `the leases after ${name}`,
      (side) => databases.on(side, context),
      `SELECT lease_key || ' ' || holder_id AS row FROM ${leases} ORDER BY lease_key`,
    );
  }
  await everywhere(bench, `DELETE FROM ${leases}`);

  // Their seller has signed in again by the time eBay would be asked.
  await everywhere(
    bench,
    `CREATE FUNCTION parity_returns() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
      UPDATE channels_ebay_seller_bindings
        SET current_connection_id = 'parity-returned', credential_reference = 'parity-returned'
        WHERE 'ebay-revocation:' || binding_id = NEW.lease_key;
      RETURN NEW;
    END $$`,
  );
  await everywhere(
    bench,
    `CREATE TRIGGER parity_returns BEFORE INSERT ON ${leases} FOR EACH ROW EXECUTE FUNCTION parity_returns()`,
  );
  grant();
  await ended(bench, "returned", 0);
  await everywhere(bench, "DROP FUNCTION parity_returns CASCADE");
  for (const side of sides)
    compare.note(`the leases on ${side}`, (await leased(bench, side)) === 0 ? null : "are still there");
  await align(bench);
}

/** The host dies, its caller leaves, and it has one connection. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const ending = (name: Name) => change(bench, connectionOf(name), "disconnect");
  for (const [n, death] of deaths("channels.connection.disconnected").entries()) {
    const name = (["lost", "kept"] as const)[n]!;
    grant();
    await dies(bench, death, ending(name), 500);
    const native = grantsAsked("native").length;
    compare.note(`eBay at ${death[0]}`, native === 0 ? null : `was asked ${native} times`);
    grant();
    await ended(bench, name, death[2] ? 0 : 1, { stored: death[2] ? 0 : 1 });
    await align(bench);
  }

  // It has ended by then, and nobody asks eBay again.
  grant();
  meanwhile(async (side) => {
    if (side === "native") await bench.native().stop("SIGKILL");
  });
  await compare.alone("the other side", "typescript", ending("asked"), "front", 200);
  const died = await send(bench.native().port, ending("asked")).then(
    ({ status }) => `answered ${status}`,
    () => null,
  );
  compare.note("the caller of the host that died while it asked eBay", died);
  meanwhile();
  await bench.restart();
  await everywhere(bench, `DELETE FROM ${leases}`);
  await align(bench);
  grant();
  await ended(bench, "asked", 0, { stored: 0 });

  grant();
  const [[, write]] = deaths("channels.connection.disconnected");
  await leaves(bench, write, ending("left"), 1);
  await until("the word to eBay of a caller who left", async () => grantsAsked("native").length === 1);
  await until("the end of it", async () => (await leased(bench, "native")) === 0);
  askedAlike(bench, "a caller who left", 1);
  await align(bench);

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  grant();
  await ended(bench, "few", 1);
  await bench.restart();
  const { rows } = await databases.on("native", context).query(`SELECT FROM ${leases}`);
  compare.note("the leases", rows.length === 0 ? null : `are ${rows.length}`);
  await align(bench);
}

export async function stored(bench: Bench) {
  const { compare, databases } = bench;
  const is = (column: string) => `'${column}', ${column} IS NOT NULL`;
  for (const [table, order, times, least] of [
    ["channels_ebay_seller_bindings", "binding_id", [], 50],
    ["channels_ebay_disconnect_records", "connection_id", ["disconnected_at"], 20],
    ["channels_connection_credentials", "connection_id", [], 20],
    ["channels_ebay_credential_refresh", "connection_id", [], 20],
    ["channels_ebay_seller_setup", "connection_id", [], 40],
    ["channels_ebay_order_reads", "connection_id", [], 1],
    ["channels_ebay_order_lines", "connection_id", [], 1],
    ["channels_ebay_sale_links", "connection_id", [], 1],
    ["channels_ebay_new_listings", "connection_id", [], 1],
    ["channels_ebay_listing_stock", "connection_id, listing_id", [], 4],
    ["channels_ebay_card_origins", "item_id", ["managed_at", "retry_at"], 2],
    ["channel_order_attention", "connection_id", [], 1],
    ["channel_fulfillment_orders", "connection_id, order_reference", [], 4],
    ["channel_outbound_operations", "operation_id", ["terminal_at"], 6],
  ] as const) {
    const names = times.map((name) => `'${name}'`).join(", ");
    const rows = await compare.rows(
      table,
      (side) => databases.on(side, context),
      `SELECT (to_jsonb(told) - ARRAY[${names}]::text[] || jsonb_build_object(${times.map(is).join(", ")}))::text AS row
        FROM ${table} AS told ORDER BY ${order}`,
    );
    compare.note(table, rows >= least ? null : `has only ${rows} rows`);
  }
  await alike(bench, "after connections ended");
}

const without = (...names: readonly string[]): EbaySettings =>
  Object.fromEntries(Object.entries(usual).filter(([name]) => !names.includes(name)));

/** Connections end here without an application or keys too, and a host that is told of no eBay answers for none. */
export async function settings(bench: Bench) {
  const { compare, at, hear } = bench;
  const none = without("EBAY_APPLICATION_CLIENT_ID", "EBAY_APPLICATION_CLIENT_SECRET", "EBAY_OAUTH_RUNAME");
  await hear({ ...none, NATIVE_EBAY_ENVIRONMENT: "off" });
  grant();
  await compare.same("the channels there are without an application", 200, at(providers, "owner"));
  await refuses(bench, "one without an application", connectionOf("off-resting"), "resume", noProvider, 409);
  await ended(bench, "off", 0);
  await hear(without("CHANNELS_CREDENTIAL_KEYRING_JSON"));
  await compare.same("the channels there are without keys", 200, at(providers, "owner"));
  await refuses(bench, "one without keys", connectionOf("keyless-resting"), "resume", noCredential, 409);
  await ended(bench, "keyless", 0);
  await hear(ebaySettings);
  const relayed = { relayed: true };
  await compare.same("the channels of a host that is told of no eBay", 200, at(providers, "owner"), relayed);
  for (const [name, what, status, body] of [
    ["relayed", "activate", 409, here],
    ["relayed-resting", "resume", 200],
    ["relayed", "disconnect", 200],
    ["relayed", "disconnect", 200],
  ] as const)
    await compare.same(`the ${what} of ${name} by it`, status, change(bench, connectionOf(name), what, body), relayed);
  await hear();
  await align(bench);
}

/** Many who end one do so once, and eBay is asked once. */
export async function races(bench: Bench) {
  const { compare } = bench;
  for (const n of [0, 1, 2] as const) {
    grant();
    const ending = change(bench, connectionOf(`raced-${n}`), "disconnect");
    await crowd(
      bench,
      "one end many times",
      [200, 409, 500],
      times(() => ending),
      () => 1,
    );
    const asked = () => grantsAsked("native").length + grantsAsked("typescript").length;
    compare.note("eBay after many", asked() === 1 ? null : `was asked ${asked()} times`);
    await compare.alone("the same end on the other side", "typescript", ending, "front", 200);

    grant();
    const either = connectionOf(`either-${n}`);
    const both = times((n) => change(bench, either, n % 3 ? "resume" : "disconnect"));
    await atOnce(bench, "both many times", [200, 409, 500], both);
    await compare.alone("the end after both", "native", change(bench, either, "disconnect"), "front", 200);
    compare.note("eBay after both", asked() === 1 ? null : `was asked ${asked()} times`);
  }
}

export async function logs({ compare, fixture, hosts }: Bench) {
  const said = hosts.logs() + hosts.exported();
  for (const reason of ["no-usable-credential", "already-revoking", "seller-binding-changed", "not-accepted"])
    compare.note("the logs", hosts.logs().includes(reason) ? null : `say nothing of ${reason}`);
  for (const [name, text] of [
    ["the application's secret", ebaySettings.EBAY_APPLICATION_CLIENT_SECRET],
    ["a seller's token", sellerTokens.refresh],
    ["a seller at eBay", "parity-seller-"],
    ["a key", "AQEBAQEB"],
    ...fixture.secrets.map((secret) => ["a secret", secret] as const),
  ] as const)
    compare.note("the logs", said.includes(text) ? `hold ${name}` : null);
}
