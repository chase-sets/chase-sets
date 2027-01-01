import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import { accounts, refusal, type CallerName, type Needs } from "./callers";
import type { Ask } from "./compare";
import { sides, type Databases, type Side } from "./databases";
import { everywhere } from "./marketplace-offer-changes";
import { unverified } from "./marketplace-offer-writes";
import { capacity } from "./marketplace-reads";
import { broken, put } from "./marketplace-review-states";
import { attempt, attempts, context, doors, ordered, praise, says, submit } from "./marketplace-review-told";
import type { Row } from "./marketplace-words";

/** A change that was sent, as its caller can ask for it. */
type Sent = Readonly<{
  kind: string;
  account: string;
  target: string;
  hash: string;
  name: string;
  isFound: boolean;
  /** The listing it is of. */
  its: string;
}>;
type Asked = Omit<Sent, "account" | "isFound" | "its"> & Readonly<{ listing?: string }>;
type Recorded = Readonly<{ account: string; stream: string; payload: Row; metadata: Row }>;
type Said = Readonly<{
  mutationKind: string;
  attemptKeyFingerprint: string;
  canonicalRequestHash: string;
  requestHash: string;
  target: Readonly<{ kind: string; id: string }>;
}>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const other = "0".repeat(64);
/** The listing a creation makes when it names none, which is where it is looked for unless the question names one. */
const listingOf = (account: string, name: string) => {
  const digest = createHash("sha256")
    .update(JSON.stringify(["listing.create", account, name]))
    .digest();
  const digits = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const id = Array.from(digest.subarray(0, 26), (byte, index) => digits[index === 0 ? byte & 7 : byte & 31]);
  return `lst_${id.join("")}`;
};

/** Every change that is recorded on a side, in the order it was stored, and which of them has a name of ours. */
async function recorded(databases: Databases, side: Side) {
  const { rows } = await databases.on(side, context).query<Recorded>(
    `SELECT for_account_id AS account, stream_id AS stream, payload, metadata FROM event_store_events
      WHERE event_type = 'marketplace.mutation-attempt.completed' OR metadata ? 'marketplaceAttempt'
      ORDER BY global_position`,
  );
  const known = attempts();
  const found = new Map<string, Sent | null>();
  for (const { account, stream, payload, metadata } of rows) {
    const said = (metadata.marketplaceAttempt ?? payload.recovery) as Said;
    const { mutationKind: kind, attemptKeyFingerprint: fingerprint } = said;
    if (found.has(fingerprint)) continue;
    const listing = stream.slice("marketplace.listing-".length);
    const target =
      said.target ??
      (kind.startsWith("seller.")
        ? { id: account, kind: "seller" }
        : kind === "listing.create"
          ? { id: String(payload.inventoryItemId), kind: "inventory-item" }
          : { id: listing, kind: "listing" });
    const isIt = (name: string) =>
      fingerprint ===
      (kind === "offer.accept"
        ? sha256(name)
        : sha256(JSON.stringify([account, kind, { id: target.id, kind: target.kind }, name])));
    const name = known.find(isIt);
    const hash = said.requestHash ?? said.canonicalRequestHash;
    const isFound = kind !== "listing.create" || (name !== undefined && listing === listingOf(account, name));
    found.set(
      fingerprint,
      name === undefined ? null : { kind, account, target: target.id, hash, name, isFound, its: listing },
    );
  }
  return [...found.values()];
}

const asked = ({ at }: Bench, by: CallerName, { kind, target, hash, name, listing }: Asked): Ask => {
  const query = new URLSearchParams({ kind, target, requestHash: hash, ...(listing && { listingId: listing }) });
  return at(`/mutation-attempts/${name}?${query.toString()}`, by);
};
const callers = { ...accounts, "platform admin": accounts.platform };
const nameOf = (account: string) =>
  (Object.entries(callers)
    .filter(([, one]) => one === account)
    .at(-1)?.[0] ?? "nobody") as CallerName;
const status = "ownerStatus";

/**
 * What became of every change that was stored so far, of these kinds at least. What the native host stored is
 * asked of the TypeScript API behind it as well.
 */
export const became = (kinds: readonly string[]) =>
  async function whatBecame(bench: Bench) {
    const { compare, databases } = bench;
    const [typescript, native] = await Promise.all(sides.map((side) => recorded(databases, side)));
    compare.note("changes that are recorded", typescript!.length === native!.length ? null : "are not as many");
    const seen = new Map<string, number>();
    for (const [index, one] of typescript!.entries()) {
      const twin = native![index];
      if (!one || !twin) {
        compare.note(`the change ${index}`, !one && !twin ? null : "is known on one side only");
        continue;
      }
      const { kind, account } = one;
      // What was asked may hold what each side made of its own, such as a time.
      if (one.hash !== twin.hash) compare.twins.pair(one.hash, twin.hash);
      const by = nameOf(account);
      // Only somebody who is signed in can ask, and not a visitor who reported something.
      if (by === "nobody") {
        await compare.same(`what a visitor asks of ${kind} ${index}`, 401, () => asked(bench, by, one));
        continue;
      }
      const of = (more: Partial<Asked> = {}, caller = by, listing?: (its: string) => string) => {
        const askOf = (sent: Sent) =>
          asked(bench, caller, { ...sent, ...(listing && { listing: listing(sent.its) }), ...more });
        const ask = { typescript: askOf(one), native: askOf(twin) };
        return (side: Side) => ask[side];
      };
      const times = seen.get(kind) ?? 0;
      seen.set(kind, times + 1);
      const told = async (name: string, ask: ReturnType<typeof of>, is: string | null, code = 200) => {
        for (const door of times === 0 ? (["front", "back"] as const) : (["front"] as const)) {
          const answers = await compare.same(`${name} of ${kind} ${index}, ${door}`, code, ask, { door });
          if (is !== null) says(bench, `${name} of ${kind} ${index}`, answers, { [status]: is });
        }
      };
      await told("what became", of(), one.isFound ? "committed" : "not-observed");
      const isMade = kind === "listing.create";
      if (isMade)
        await told(
          "what became at its id",
          of({}, by, (its) => ` ${its}\ufeff`),
          "committed",
        );
      if (times > 0) continue;
      if (isMade) {
        const somebody = by === "stranger" ? "owner" : "stranger";
        await told("what became at another id", of({ listing: "lst_none" }), "not-observed");
        await told("what became at no id", of({ listing: " " }), one.isFound ? "committed" : "not-observed");
        await told(
          "another account at its id",
          of({}, somebody, (its) => its),
          "not-observed",
        );
        await told(
          "another name at its id",
          of({ name: attempt() }, by, (its) => its),
          "not-observed",
        );
        await told(
          "another request at its id",
          of({ hash: other }, by, (its) => its),
          "not-observed",
        );
      }
      const isTold = /^(review\.|listing\.report$|offer-payment)/u.test(kind);
      await told("another request", of({ hash: other }), isTold ? "conflict" : "not-observed");
      await told("another name", of({ name: attempt() }), "not-observed");
      const stranger = by === "stranger" ? "owner" : "stranger";
      // Another account may have sent one of its own by the same name.
      const theirs = typescript!.find(
        (two) =>
          two?.account === accounts[stranger] &&
          [two.kind, two.target, two.name].join() === [kind, one.target, one.name].join(),
      );
      const isTheirs = theirs?.hash === one.hash ? "committed" : "conflict";
      if (kind.startsWith("offer-payment")) await told("another account", of({}, stranger), null, 404);
      else await told("another account", of({}, stranger), theirs ? isTheirs : "not-observed");
      // The name of an acceptance is of that alone, and what a seller sets is of the seller.
      const isOwn = kind.startsWith("seller.");
      if (kind.startsWith("offer-payment")) await told("another target", of({ target: "acc_other" }), null, 404);
      else await told("another target", of({ target: "other_1" }), isOwn ? "committed" : null);
      await told(
        "another kind",
        of({ kind: kind === "review.reply" ? "review.report" : "review.reply" }),
        "not-observed",
      );
    }
    for (const kind of kinds) compare.note(`what became of ${kind}`, seen.has(kind) ? null : "is not asked");
  };

/** Who may ask is who may send the change. */
export async function attemptCallers(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, caller] of Object.entries(fixture.callers) as [
    CallerName,
    Bench["fixture"]["callers"][CallerName],
  ][]) {
    const may = (needs: Needs) => refusal(caller, needs);
    const changing = unverified.has(name) ? null : may("offers.manage");
    const making = name === "checkout guest" ? 403 : may(name.includes("agent") ? "offers.manage" : "a caller");
    for (const [kind, refused] of [
      ["offer.submit", making],
      ["offer.accept", may("offers.manage")],
      ["offer.decline", may("offers.manage")],
      ["offer.update-price", changing],
      ["offer-policy.command", changing],
      ["review.submit", may("a caller")],
      ["listing.publish", may("a caller")],
      ["seller.away", may("a caller")],
    ] as const) {
      const ask = asked(bench, name, { kind, target: "one_1", hash: other, name: attempt() });
      await compare.same(`${kind} asked by ${name}`, refused ?? 200, ask);
    }
    // How an account pays is of that account, and a question that says nothing is one.
    const payment = { kind: "offer-payment-authorization.command", target: "one_1", hash: other, name: attempt() };
    await compare.same(`how one pays, asked by ${name}`, changing ?? 404, asked(bench, name, payment));
    await compare.same(`nothing asked by ${name}`, may("a caller") ?? 400, bench.at("/mutation-attempts/a", name));
  }
}

/** What no change can have been sent with. */
export async function attemptRefusals(bench: Bench) {
  const { compare, at } = bench;
  const right = { kind: "review.submit", target: "ord_1", hash: other, name: "parity-attempt-that-is-none" };
  const engine = "repricing:evt_1:cat_1:lst_1:price";
  const sale = "sell-confirm:sale_1:line_1:match:off_1";
  for (const [name, more, code] of [
    ["one that is right", {}, 200],
    ["no kind", { kind: "" }, 400],
    ["another kind", { kind: "review.remove" }, 400],
    ["a kind in capitals", { kind: "Review.submit" }, 400],
    ["no target", { target: "" }, 400],
    ["a target with a space", { target: "ord 1" }, 400],
    ["a target of another alphabet", { target: "ord_\u00e9" }, 400],
    ["the longest target", { target: "a".repeat(1_024) }, 200],
    ["a longer target", { target: "a".repeat(1_025) }, 400],
    ["no hash", { hash: "" }, 400],
    ["a hash in capitals", { hash: "A".repeat(64) }, 400],
    ["a short hash", { hash: "0".repeat(63) }, 400],
    ["the shortest name", { name: "a".repeat(22) }, 200],
    ["a shorter name", { name: "a".repeat(21) }, 400],
    ["the longest name", { name: "a".repeat(128) }, 200],
    ["a longer name", { name: "a".repeat(129) }, 400],
    ["a name with a space", { name: `${"a".repeat(30)}%20` }, 400],
    ["an engine's name of a price", { kind: "listing.update-price", name: engine }, 200],
    ["an engine's name of a pause", { kind: "listing.pause", name: engine }, 400],
    ["an engine's name of a review", { name: engine }, 400],
    ["the longest of an engine's", { kind: "listing.update-price", name: "repricing:".padEnd(512, "a") }, 200],
    ["a longer one", { kind: "listing.update-price", name: "repricing:".padEnd(513, "a") }, 400],
    ["a sale's name of an acceptance", { kind: "offer.accept", name: sale }, 200],
    ["a sale's name of a refusal", { kind: "offer.decline", name: sale }, 400],
    ["a setting of any target", { kind: "seller.away", target: "ord 1" }, 200],
    ["a listing with a space", { kind: "listing.pause", target: "lst 1" }, 400],
    ["the longest id", { kind: "listing.create", listing: ` ${"a".repeat(1_024)} ` }, 200],
    ["a longer id", { kind: "listing.create", listing: "a".repeat(1_025) }, 400],
    ["an id with a space", { kind: "listing.create", listing: "lst \u00e9" }, 200],
    ["an id with a zero", { kind: "listing.create", listing: "lst\u0000" }, 200],
    ["a longer id of a pause", { kind: "listing.pause", listing: "a".repeat(1_025) }, 200],
  ] as const satisfies readonly (readonly [string, Partial<Asked>, number])[])
    await compare.same(`${name} in a question`, code, asked(bench, "owner", { ...right, ...more }));
  const query = `kind=review.submit&target=ord_1&requestHash=${other}`;
  for (const [name, path, code] of [
    ["twice the kind", `${right.name}?kind=review.reply&${query}`, 200],
    ["more than is asked", `${right.name}?${query}&more=1`, 200],
    ["nothing", right.name, 400],
  ] as const)
    await compare.same(`${name} in a question`, code, at(`/mutation-attempts/${path}`, "owner"));
}

/** What is told of a change whose record no command wrote. */
export async function attemptsDamaged(bench: Bench) {
  const { compare, databases, at } = bench;
  const seller = "stranger";
  const review = submit(bench, praise(await ordered(bench)));
  await compare.same("a review before the damage", 201, review);
  const limited = { method: "POST", body: { idempotencyKey: attempt(), maxOpenOrders: 17 } };
  await compare.same("a limit before the damage", 200, at(capacity, seller, limited));
  const [typescript, native] = await Promise.all(sides.map((side) => recorded(databases, side)));
  const lastOf = (sent: readonly (Sent | null)[] | undefined, kind: string) =>
    asked(bench, seller, sent!.filter((one) => one?.kind === kind).at(-1)!);
  const asks = (kind: string) => {
    const ask = { typescript: lastOf(typescript, kind), native: lastOf(native, kind) };
    return (side: Side) => ask[side];
  };
  for (const [kind, event, cases] of [
    [
      "review.submit",
      "marketplace.mutation-attempt.completed",
      [
        ["that says more", "payload = payload || '{\"more\": 1}'", "ambiguous"],
        ["of another version", put("result,version", "2"), "ambiguous"],
        ["that came to nothing", "payload = payload - 'result'", "ambiguous"],
        ["that is not done", put("recovery,ownerStatus", '"prepared"'), "ambiguous"],
        ["for another", put("recovery,canonicalRequestHash", `"${other}"`), "conflict"],
        ["of another kind", "event_type = 'marketplace.mutation-attempt.begun'", "ambiguous"],
        ["of another account", `for_account_id = '${accounts.owner}'`, "not-observed"],
      ],
    ],
    [
      "review.submit",
      "marketplace.review.submitted",
      [
        ["of a review that says something else", put("feedback", '"Other."'), "ambiguous"],
        ["of a review of another kind", "event_type = 'marketplace.review.begun'", "ambiguous"],
      ],
    ],
    [
      "seller.order-capacity",
      "marketplace.seller-order-capacity.set",
      [
        ["of another kind", "event_type = 'marketplace.seller-order-capacity.begun'", "ambiguous"],
        ["of another account", `for_account_id = '${accounts.owner}'`, "not-observed"],
      ],
    ],
  ] as const)
    for (const [name, set, is] of cases)
      await broken(bench, event, set, async () => {
        for (const [door] of doors) {
          const answers = await compare.same(`a record ${name}, ${door}`, 200, asks(kind), { door });
          says(bench, `a record ${name}, ${door}`, answers, { [status]: is });
        }
      });
  const move = (to: number) =>
    everywhere(
      bench,
      `UPDATE event_store_events SET stream_version = stream_version + $2 WHERE stream_id = $1
        AND global_position = (SELECT max(global_position) FROM event_store_events WHERE stream_id = $1)`,
      [`marketplace.seller-order-capacity-${accounts[seller]}`, to],
    );
  await move(1);
  const gone = await compare.same("a record behind a gap", 200, asks("seller.order-capacity"));
  says(bench, "a record behind a gap", gone, { [status]: "ambiguous" });
  await move(-1);
  for (const kind of ["review.submit", "seller.order-capacity"]) {
    const answers = await compare.same(`${kind} with nothing wrong`, 200, asks(kind));
    says(bench, `${kind} with nothing wrong`, answers, { [status]: "committed" });
  }
  await compare.same("no limit again", 200, {
    ...at(capacity, seller, { method: "DELETE" }),
    headers: { ...at(capacity, seller).headers, "idempotency-key": attempt() },
  });
}
