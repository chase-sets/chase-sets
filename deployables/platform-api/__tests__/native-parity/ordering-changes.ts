import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Seen, Subscribed } from "./freshness";
import { noted, photographed, policies, policy, purchases, reviewedAt, reviews, told } from "./ordering-fixtures";
import { accepted, bySide, capacity, inForce, postage, purchase, sale } from "./ordering-reads";

/** Runs one statement on the ordering database of both sides. */
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "ordering").query(sql, [...values]);
};

/** What an order kept of a listing, in a form nobody writes, and a time without an end. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const asks = [
    ["purchase", at(purchase(purchases.pictured), "owner")],
    ["sale", at(sale(purchases.pictured), "stranger")],
  ] as const;
  const keep = (snapshot: unknown) =>
    everywhere(bench, "UPDATE ordering_order_line_pages SET listing_evidence_snapshot = $1 WHERE line_id = $2", [
      JSON.stringify(snapshot),
      id("oln", purchases.pictured * 100 + 2),
    ]);
  for (const snapshot of [{}, { evidence: {} }]) {
    await keep(snapshot);
    for (const [name, ask] of asks)
      await compare.same(`a ${name} whose photos are ${JSON.stringify(snapshot)}`, 500, ask);
  }
  await compare.same("a list does not read them", 200, at(bySide.purchases, "owner"));
  await keep(photographed(id("lst", purchases.pictured)));
  for (const [name, ask] of asks) await compare.same(`a ${name} whose photos can be read`, 200, ask);

  const until = (time: string) =>
    everywhere(bench, "UPDATE ordering_order_pages SET payment_deadline_at = $1 WHERE order_id = $2", [
      time,
      id("ord", purchases.bare),
    ]);
  for (const time of ["infinity", "-infinity"]) {
    await until(time);
    // Nobody writes one. The TypeScript API answers null for it.
    const ask = at(purchase(purchases.bare), "owner");
    const answer = await compare.alone(`an order due at ${time}`, "typescript", ask, "front", 200);
    compare.note(`an order due at ${time}`, /"payment_deadline_at":null/u.test(answer.text) ? null : "is told");
    await compare.alone(`an order due at ${time}`, "native", ask, "front", 500);
  }
  await until("2026-12-01T00:00:00.000001Z");
  await compare.same("an order due at a time", 200, at(purchase(purchases.bare), "owner"));
}

const orders = "ordering-order-projection";
const opportunities = "ordering-order-review-opportunity-projection";
const supply = "ordering-marketplace-supply-input-projection";
const stock = "ordering-inventory-supply-input-projection";
const acceptance = "ordering-marketplace-offer-acceptance";
const policyPages = "ordering-postage-policy-projection";

/** The checkpoints that hold what the reaction, and what reads its orders, made of each event. */
const ofAcceptance = `${acceptance}:marketplace:v4`;
const ofOrders = `${orders}:ordering:v1`;

/** Eight contexts share the prefix, and the apps name the one they read. */
const reading =
  (bench: Bench) =>
  (path: string, sources: Readonly<Record<string, Seen>>, reads = "ordering", caller: CallerName = "owner"): Ask => {
    const ask = fresh.after(bench, path, sources, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };
const caughtUp =
  (bench: Bench) =>
  (source: string, position: number, ...projections: readonly Subscribed[]) =>
    fresh.applied(bench, "ordering", source, position, projections);

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const [after, applied] = [reading(bench), caughtUp(bench)];
  const lists = [bySide.purchases, bySide.sales];
  const singles = [purchase(1), sale(101), capacity, accepted(id("ofr", 1))];

  for (const path of [...lists, ...singles])
    await compare.same(`${path} before it began`, 503, after(path, { ordering: noted.ordering }));
  await applied("ordering", noted.ordering - 1, [orders, 1]);
  await compare.same("one event behind", 503, after(bySide.sales, { ordering: noted.ordering }));
  await compare.same("up to the event before", 200, after(bySide.sales, { ordering: noted.ordering - 1 }));
  await applied("ordering", noted.ordering, [orders, 1]);
  for (const path of lists) await compare.same(`${path} is there`, 200, after(path, { ordering: noted.ordering }));
  for (const path of singles)
    await compare.same(`${path} waits for reviews`, 503, after(path, { ordering: noted.ordering }));
  await applied("ordering", noted.ordering, [opportunities, 2]);
  for (const path of singles)
    await compare.same(`${path} when all is there`, 200, after(path, { ordering: noted.ordering }));
  for (const source of ["fulfillment", "platform-operations"] as const) {
    const named = { [source]: noted[source] };
    await compare.same(`an order after a change in ${source}`, 503, after(purchase(1), named));
    await compare.same(`a list does not wait for ${source}`, 200, after(bySide.purchases, named));
    await applied(source, noted[source], [opportunities, 2]);
    await compare.same(`an order with the change in ${source}`, 200, after(purchase(1), named));
  }

  for (const [source, projection] of [
    ["catalog", supply],
    ["inventory", stock],
  ] as const) {
    const named = { [source]: noted[source] };
    await compare.same(`purchases after a change in ${source}`, 503, after(bySide.purchases, named));
    await compare.same(`sales do not wait for ${source}`, 200, after(bySide.sales, named));
    await applied(source, noted[source], [projection, 1]);
    if (source === "catalog") {
      await compare.same("purchases still wait for card printing", 503, after(bySide.purchases, named));
      await applied(source, noted[source], [["ordering-catalog-card-variant-projection", 1]]);
    }
    await compare.same(`purchases with the change in ${source}`, 200, after(bySide.purchases, named));
  }
  // It is followed, but by nothing any of these is made of, and Collections by nothing at all.
  for (const source of ["identity", "payments", "collections"])
    for (const path of [bySide.purchases, purchase(1), postage])
      await compare.same(`${path} does not wait for ${source}`, 200, {
        ...after(path, { [source]: 99 }, "ordering", path === postage ? "platform admin" : "owner"),
      });

  // The TypeScript API waits for whichever context is named, and the native host for the one it reads.
  const another = after(bySide.sales, { catalog: noted.catalog }, "marketplace");
  await compare.alone("a read that names another context", "typescript", another, "front", 503);
  await compare.alone("a read that names another context", "native", another, "front", 200);

  for (const path of [postage, inForce(), `${postage}/${policy(policies.now)}`]) {
    const ask = () => after(path, { ordering: noted.ordering }, "ordering", "platform admin");
    if (path === postage) {
      await compare.same("policies before they are there", 503, ask());
      await applied("ordering", noted.ordering, [policyPages, 1]);
    }
    await compare.same(`${path} with the policies`, 200, ask());
  }
}

/** An offer that was accepted becomes an order somewhere else, and the lists wait for that too. */
export async function afterAnOffer(bench: Bench) {
  const { compare, databases } = bench;
  const [after, applied] = [reading(bench), caughtUp(bench)];
  type Stored = Readonly<{ event_id: string; stream_id: string; stream_version: string; global_position: string }>;
  // Both sides hold copies of the same events.
  const stored = async (context: "marketplace" | "ordering", type: string) => {
    const { rows } = await databases
      .on("native", context)
      .query<Stored>("SELECT * FROM event_store_events WHERE event_type = $1", [type]);
    return { ...rows[0]!, position: Number(rows[0]!.global_position), type };
  };
  type Event = Awaited<ReturnType<typeof stored>>;
  const [offer, withdrawal] = [await stored("marketplace", told.accepted), await stored("marketplace", told.withdrawn)];
  const [created, claimed] = [await stored("ordering", told.created), await stored("ordering", told.claimed)];
  const last = withdrawal.position;
  const naming = (...events: readonly string[]) => ({ marketplace: { position: last, events } });
  const [both, sales] = [[bySide.purchases, bySide.sales], [bySide.sales]];
  const lists = async (name: string, status: number, sources: Readonly<Record<string, Seen>>, paths = both) => {
    for (const path of paths) await compare.same(`${path} ${name}`, status, after(path, sources));
  };
  const made = (status: string, outputs: readonly Event[] | null) =>
    everywhere(
      bench,
      `INSERT INTO event_subscription_applications
          (projection_key, event_id, stream_id, stream_version, global_position, event_type, status,
            output_global_positions, started_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())
        ON CONFLICT (projection_key, event_id)
          DO UPDATE SET status = EXCLUDED.status, output_global_positions = EXCLUDED.output_global_positions`,
      [
        ofAcceptance,
        offer.event_id,
        offer.stream_id,
        offer.stream_version,
        offer.position,
        offer.type,
        status,
        outputs?.map(({ position }) => position) ?? null,
      ],
    );

  await lists("before the offer was seen", 503, naming(offer.event_id));
  await applied("marketplace", last, [acceptance, 4]);
  await lists("wait for its price too", 503, naming(withdrawal.event_id), [bySide.purchases]);
  await applied("marketplace", last, [supply, 3]);
  await lists("after a withdrawal nobody handles", 200, naming(withdrawal.event_id));
  await lists("while nothing is known of the offer", 503, naming(offer.event_id), sales);
  await lists("after an event nobody has", 503, naming(id("evt", 9_999)), sales);
  await made("started", null);
  await lists("while an order is being made", 503, naming(offer.event_id), sales);
  await made("applied", []);
  await lists("when no order was made", 200, naming(offer.event_id));
  await made("applied", [claimed]);
  await lists("when nothing they show was made", 200, naming(offer.event_id));
  await made("applied", [created, claimed]);
  await lists("while the order is not listed", 503, naming(offer.event_id, withdrawal.event_id));
  await applied("ordering", created.position, [orders, 1]);
  await lists("when the order is listed", 200, naming(offer.event_id, withdrawal.event_id));
  // A record that does not say what was made may be one that is still being written.
  await made("applied", null);
  await lists("when nobody knows what was made", 503, naming(offer.event_id), sales);
  // Without the events' ids it can only be told that all is there that was there by then.
  await lists("behind something newer", 503, { marketplace: last });
  await applied("ordering", claimed.position, [orders, 1]);
  await lists("with all there is", 200, { marketplace: last });
  await made("applied", [created]);

  /** Stops one projection at one event, asks, and lets it go on. */
  const stopped = async (name: string, key: string, projection: string, event: Event) => {
    const at = [key, event.stream_id, event.position, event.stream_version];
    for (const state of ["blocked", "retrying"]) {
      await everywhere(
        bench,
        `INSERT INTO event_projection_blocked_streams
            (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
              last_seen_global_position, state, updated_at)
          VALUES ($1, $2, $3, $4, $3, $5, now())`,
        [...at, state],
      );
      await lists(`when ${name} is ${state} at its stream`, 500, naming(offer.event_id));
      await everywhere(bench, "UPDATE event_projection_blocked_streams SET state = 'resolved'");
      await lists(`when ${name} was ${state} at its stream`, 200, naming(offer.event_id));
      await everywhere(bench, "DELETE FROM event_projection_blocked_streams");
    }
    await everywhere(
      bench,
      `INSERT INTO event_projection_poison_events
          (projection_key, event_id, projection_name, projection_kind, stream_id, stream_version, event_type,
            global_position, failure_kind, error_message, state, first_seen_at, last_seen_at)
        VALUES ($1, $5, $6, 'subscription', $2, $4, $7, $3, 'poison', 'parity', 'blocked', now(), now())`,
      [...at, event.event_id, projection, event.type],
    );
    await lists(`when ${name} cannot apply it`, 500, naming(offer.event_id));
    await everywhere(bench, "DELETE FROM event_projection_poison_events");
  };
  await stopped("the reaction", ofAcceptance, acceptance, offer);
  await stopped("the list", ofOrders, orders, created);
  await lists("in the end", 200, naming(offer.event_id));
}

type Reviewed = Readonly<{
  reviewOutcome: Readonly<{
    status: string;
    opportunity: Readonly<{ submission_state: string; revealed: boolean; active_review_id: string | null }> | null;
  }>;
}>;

/** What an order says about reviewing the other side, once the projection behind it can be relied on. */
export async function reviewOutcomes(bench: Bench) {
  const { compare, at } = bench;
  const outcome = async (name: string, n: number, right: string, caller: CallerName = "owner") => {
    const path = caller === "stranger" ? purchase(n) : sale(n);
    const { native } = await compare.same(`${name}, asked by ${caller}`, 200, at(path, caller));
    if (native.status !== 200) return;
    const { status, opportunity } = native.json<Reviewed>().reviewOutcome;
    const is = opportunity
      ? [opportunity.submission_state, opportunity.active_review_id && "written", opportunity.revealed && "revealed"]
          .filter(Boolean)
          .join(" ")
      : status;
    compare.note(`${name}, asked by ${caller}`, is === right ? null : `is ${is}, not ${right}`);
  };
  await outcome("before the projection was built", reviews.open, "unavailable");

  const generation = (state: string) =>
    everywhere(
      bench,
      `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
        VALUES ('ordering', $1, $2, now())
        ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = EXCLUDED.state`,
      [opportunities, state],
    );
  const revision = (n: number) =>
    everywhere(
      bench,
      `INSERT INTO event_projection_group_revisions (target_context_name, projection_name, projection_revision, updated_at)
        VALUES ('ordering', $1, $2, now())
        ON CONFLICT (target_context_name, projection_name)
          DO UPDATE SET projection_revision = EXCLUDED.projection_revision`,
      [opportunities, n],
    );
  const applied = caughtUp(bench);
  await generation("active");
  await revision(2);
  await outcome("before Marketplace was followed", reviews.open, "unavailable");
  await applied("marketplace", 8, [opportunities, 2]);
  await outcome("before what it was made of", reviews.open, "unavailable");
  await applied("marketplace", reviewedAt, [opportunities, 2]);

  for (const [name, right] of [
    ["open", "allowed"],
    ["over", "expired"],
    ["ended", "expired"],
    ["held", "held written"],
    ["written", "allowed written"],
    ["revealed", "allowed written revealed"],
    ["none", "ready"],
    ["invalid", "unavailable"],
    ["malformed", "unavailable"],
    ["ofOthers", "unavailable"],
    ["behind", "unavailable"],
    ["unknownSource", "unavailable"],
    ["ahead", "unavailable"],
    ["untold", "unavailable"],
  ] as const satisfies readonly (readonly [keyof typeof reviews, string])[])
    for (const caller of ["owner", "stranger"] as const) await outcome(name, reviews[name], right, caller);
  // It takes two permissions, and the order is there without them.
  for (const caller of ["manager", "viewer", "fulfillment member"] as const)
    await compare.same(`a review, asked by ${caller}`, 200, at(sale(reviews.open), caller));
  await outcome("a review", reviews.open, "unavailable", "viewer");

  const key = `${opportunities}:fulfillment:v2`;
  const marker = [
    "UPDATE event_projection_recovery_markers SET last_global_position = $2 WHERE projection_key = $1",
    [key, 0],
  ] as const;
  for (const [name, change, back] of [
    ["while it is rebuilt", () => generation("rebuilding"), () => generation("active")],
    ["when a rebuild failed", () => generation("failed"), () => generation("active")],
    ["of an earlier revision", () => revision(1), () => revision(2)],
    ["behind a crash", () => everywhere(bench, ...marker), () => applied("fulfillment", 3, [opportunities, 2])],
    [
      "with a blocked stream",
      () =>
        everywhere(
          bench,
          `INSERT INTO event_projection_blocked_streams
              (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
                last_seen_global_position, state, updated_at)
            VALUES ($1, 'fulfillment.parity', 1, 1, 1, 'retrying', now())`,
          [key],
        ),
      () => everywhere(bench, "UPDATE event_projection_blocked_streams SET state = 'resolved'"),
    ],
  ] as const) {
    await change();
    await outcome(name, reviews.open, "unavailable");
    await back();
    await outcome(`no longer ${name}`, reviews.open, "allowed");
  }
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["what is to be sent", 401, at("/account/sales/shipments", "nobody")],
    ["how channels ship", 401, at("/account/sales/channel-shipping-preferences", "nobody")],
    ["a purchase that is cancelled", 401, at(`${purchase(1)}/cancel`, "nobody", post)],
    ["a sale that is cancelled", 401, at(`${sale(101)}/cancel`, "nobody", post)],
    ["a policy that is written", 401, at(postage, "nobody", post)],
    ["a policy that is tried", 401, at(`${postage}/preview`, "nobody", post)],
    ["a policy that is changed", 401, at(`${postage}/${policy(1)}`, "nobody", { ...post, method: "PUT" })],
    ["a policy that is retired", 401, at(`${postage}/${policy(1)}/retire`, "nobody", post)],
    ["a path with a slash at its end", 404, at(`${bySide.purchases}/`, "owner")],
    ["policies with a slash at their end", 404, at(`${postage}/`, "platform admin")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at(`${bySide.purchases}/no%2Dorder`, "owner")],
    ["a method the path does not have", 404, at(purchase(1), "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/purchases/{id}" });
  await compare.same("handed back", 200, at(purchase(purchases.pictured), "owner"), relay);
  await compare.same("not handed back", 200, at(sale(purchases.pictured), "stranger"));
  // Photos that are not served over https are left out, and the order is answered.
  await bench.restart({ MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "http://photos.example.test" });
  const plain = await compare.alone("no photos", "native", at(purchase(purchases.pictured), "owner"), "front", 200);
  compare.note("no photos", plain.text.includes("photos.example.test") ? "has some" : null);
  await bench.restart();
}

/** Nothing has been written, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["ordering_order_pages", "order_id"],
    ["ordering_order_line_pages", "line_id"],
    ["ordering_order_hold_pages", "hold_id"],
    ["ordering_payment_deadline_inputs", "order_id"],
    ["ordering_offer_acceptance_inputs", "offer_id"],
    ["ordering_seller_open_order_claims", "order_id"],
    ["ordering_order_review_opportunity_pages", "order_id"],
    ["ordering_postage_policy_pages", "policy_id"],
    ["ordering_postage_policy_history", "history_id"],
    ["event_store_events", "global_position"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "ordering");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/purchases/{id}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, accounts.owner])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
