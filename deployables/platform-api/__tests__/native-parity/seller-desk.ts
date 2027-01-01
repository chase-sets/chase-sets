import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, type Caller, type CallerName } from "./callers";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import { everywhere } from "./fulfillment-choices";
import { seedStreams } from "./fulfillment-histories";
import { recordOf, smallOnes } from "./fulfillment-picked";
import { confirmed, fence, works } from "./fulfillment-postage";
import { ago, hour, minute } from "./times";

const path = "/account/seller-attention-queue";
const needed = ["inventory", "listings", "offers", "fulfillment", "payouts", "channels"].map((of) => `${of}.view`);
/** Whose orders were sold on other channels, and who has everything else. */
const [picker, owner]: readonly CallerName[] = ["recovery", "owner"];

type Item = Readonly<{ source: string; severity: string; summary: Readonly<{ code: string; params: unknown }> }>;
type Source = Readonly<{ id: string; status: string; itemCount: number; reason?: string }>;
type Queue = Readonly<{ rollup: { total: number }; items: readonly Item[]; sources: readonly Source[] }>;

const ask = ({ at }: Bench, caller: CallerName, method = "GET") => at(path, caller, { method });
const read = async (bench: Bench, name: string, caller: CallerName, relayed = false) =>
  (await bench.compare.same(name, 200, ask(bench, caller), { relayed })).native.json<Queue>();
const countOf = (queue: Queue, id: string) => queue.sources.find((source) => source.id === id)?.itemCount;
/** How many of a kind of work there is. */
const work = (queue: Queue, code: string) =>
  (queue.items.find((item) => item.summary.code === code)?.summary.params as { count: number } | undefined)?.count ?? 0;

/** All six permissions are asked for, not one of them. */
const refusal = ({ may }: Caller) =>
  may === null ? 401 : needed.every((permission) => may.includes(permission)) ? 200 : 403;

export async function callers(bench: Bench) {
  const found = new Set<number>();
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const status = refusal(caller);
    found.add(status);
    for (const method of ["GET", "HEAD"])
      await bench.compare.same(`${method} by ${name}`, status, ask(bench, name as CallerName, method));
  }
  bench.compare.note("the answers", found.size === 3 ? null : `are ${[...found].join()}`);
}

export async function told(bench: Bench) {
  const { compare } = bench;
  const queue = await read(bench, "what waits for the owner", owner!);
  await compare.same("the same at the back", 200, ask(bench, owner!), { door: "back" });
  for (const { id, status, itemCount } of queue.sources) {
    const isTold = status === "available" && itemCount > 0;
    compare.note(id, isTold ? null : `is ${status} with ${itemCount}`);
  }
  // Of so many payouts that are open none is told.
  const stranger = await read(bench, "what waits for the stranger", "stranger");
  compare.note("too many payouts", countOf(stranger, "settlement-blocked-payout") === 0 ? null : "are told");
}

export async function channelOrders(bench: Bench) {
  const { compare, databases } = bench;
  const before = await read(bench, "orders of other channels", picker!);
  const [ready, blocked] = ["channel-orders-ready", "channel-orders-blocked"].map((code) => work(before, code));
  compare.note("orders of other channels", ready! > 60 && blocked === 9 ? null : `are ${ready} and ${blocked}`);

  const [bought, tested, lead, combined, open, waiting] = smallOnes as [string, ...string[]];
  await confirmed(bench, "to ship", {
    boxes: { one: { orders: [bought], purchase: { status: "effect-applied" } } },
  });
  // A test label keeps no order from a real one, and the package of another seller is not theirs.
  await works(bench, "a test", tested!, "a test", { provider_mode: "test" });
  await works(bench, "of a stranger", open!, "of a stranger", { seller_account_id: accounts.stranger });
  await fence(bench, "a package that was bought", combined!, lead!, { status: "effect-applied" });
  await fence(bench, "a package that may be", waiting!, "large", { status: "ambiguous" });
  const after = await read(bench, "orders with labels", picker!);
  compare.note("packages to ship", work(after, "channel-packages-to-ship") > 0 ? null : "are none");
  const left = ready! - work(after, "channel-orders-ready");
  // The one with a label of its own, and the two that share a package.
  compare.note("orders with labels", left === 3 ? null : `are ${left}`);
  for (const side of sides) {
    const { rows } = await databases.on(side, "fulfillment").query<{
      status: string;
    }>("SELECT status FROM fulfillment_postage_label_operations WHERE subject_id = $1", [recordOf(combined!)]);
    compare.note(
      `the place on the ${side} side`,
      rows[0]?.status === "effect-applied" ? null : `is ${rows[0]?.status}`,
    );
  }
  await compare.same("the same again", 200, ask(bench, picker!));
}

/** A halt is told of from its own events, whatever its page says. */
export async function halted(bench: Bench) {
  const isHalted = async (name: string, caller: CallerName) =>
    (await read(bench, name, caller)).items.some((item) => item.summary.code === "repricing-halt-engaged");
  const { compare, databases } = bench;
  compare.note("a halt only its page has", (await isHalted("a halt only its page has", owner!)) ? "is told" : null);
  for (const [n, step] of ["engaged", "released", "engaged"].entries()) {
    for (const side of sides)
      await seedStreams(databases.on(side, "pricing"), [
        {
          stream: `pricing.repricing-halt-${accounts.recovery}`,
          events: [[`pricing.repricing-halt.${step}`, { changedAt: ago(hour - n * minute) }]],
          account: accounts.recovery,
          after: n,
        },
      ]);
    const name = `prices that are ${step}, ${n}`;
    compare.note(name, (await isHalted(name, picker!)) === (step === "engaged") ? null : "are told otherwise");
  }
}

/** A read that names a change and Marketplace, as the seller's app does, waits for what Marketplace makes of it. */
export async function readAfter(bench: Bench) {
  const { compare } = bench;
  const position = await fresh.append(bench, "pricing", "pricing.parity-desk", ["pricing.parity.noted"]);
  const named = (source: "pricing" | "channels", at: number, caller = owner!) => {
    const ask = fresh.after(bench, path, { [source]: at }, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "marketplace" } };
  };
  const asks = (at: number, caller = owner!) => named("pricing", at, caller);
  const followed = (to: number) =>
    fresh.applied(bench, "marketplace", "pricing", to, [["marketplace-managed-offer-reaction", 1]]);
  await compare.same("a change nothing was made of", 503, asks(position));
  await compare.same("HEAD of the same", 503, { ...asks(position), method: "HEAD" });
  await followed(position - 1);
  await compare.same("one that is behind", 503, asks(position));
  await compare.same("the change before it", 200, asks(position - 1));
  await followed(position);
  await compare.same("one that is reached", 200, asks(position));
  await compare.same("a stranger to it", 200, asks(position, "stranger"));
  // Marketplace follows nothing of the contexts that only make the list longer.
  await compare.same("a change of Channels", 200, named("channels", 1_000_000));
}

export async function unread(bench: Bench) {
  const { compare, databases } = bench;
  for (const [context, table, caller, ...missing] of [
    ["fulfillment", "fulfillment_shipment_pages", owner, "fulfillment-ship-by"],
    ["channels", "channel_fulfillment_orders", picker, "fulfillment-channel-orders"],
    ["channels", "channel_connection_health", owner, "channel-action"],
    ["inventory", "inventory_import_batch_rows", owner, "inventory-resolution"],
    ["settlement", "settlement_payout_pages", owner, "settlement-blocked-payout"],
    ["pricing", "pricing_repricing_listing_outcomes", owner, "pricing-repricing"],
    ["marketplace", "marketplace_offer_seller_declines", owner, "offer-response"],
    ["marketplace", "marketplace_listing_pages", owner, "offer-response", "listing-action"],
  ] as const) {
    const rename = async (from: string, to: string) => {
      for (const side of sides) await databases.on(side, context).query(`ALTER TABLE ${from} RENAME TO ${to}`);
    };
    const name = `without ${table}`;
    await rename(table, "parity_hidden");
    const { native } = await compare.same(name, 200, ask(bench, caller!));
    await rename("parity_hidden", table);
    const { sources } = native.json<Queue>();
    const gone = sources.filter((source) => source.status === "unavailable");
    const ids = gone.map((source) => source.id).join();
    compare.note(name, ids === missing.join() ? null : `${ids} cannot be read`);
    const other = gone.filter((source) => source.reason !== "source unavailable");
    compare.note(`why ${name}`, other.length ? JSON.stringify(other) : null);
    await compare.same(`with ${table} again`, 200, ask(bench, caller!));
  }
}

export async function relayed(bench: Bench) {
  // What an order is told by is made by the TypeScript API alone, and read by either host from then on.
  await everywhere(
    bench,
    `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary = NULL
     WHERE channel_fulfillment_record_id = $1`,
    [recordOf("observed")],
  );
  await read(bench, "an order that is not prepared", picker!, true);
  await read(bench, "once it is prepared", picker!);
  const unusable: Record<string, string>[] = [{ EASYPOST_API_KEY: "" }, { EASYPOST_MODE: "live" }];
  for (const settings of unusable) {
    await bench.restart(settings);
    const name = `a host with ${JSON.stringify(settings)}`;
    await read(bench, name, picker!, true);
    // Who may not is told so by this host all the same.
    await bench.compare.same(`nobody at ${name}`, 401, ask(bench, "nobody"));
  }
  await bench.restart();
  await read(bench, "a host with the account again", picker!);
}

/** Reading changed nothing but the place of the combined order. */
export async function stored({ compare, databases }: Bench) {
  for (const [context, table, order, row] of [
    [
      "fulfillment",
      "fulfillment_postage_label_operations",
      "tenant_id, key_digest",
      "to_jsonb(row) - '{claim_token,claim_expires_at}'::text[]",
    ],
    ["fulfillment", "event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
    ["settlement", "event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const sql = `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${order}`;
    await compare.rows(`${context}: ${table}`, (side: Side) => databases.on(side, context), sql);
  }
}
