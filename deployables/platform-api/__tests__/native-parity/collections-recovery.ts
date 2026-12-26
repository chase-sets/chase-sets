import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { newList } from "./collections-additions";
import { configured, guests, items, lists, options, plain } from "./collections-fixtures";
import { guestHeader, intentOf, keep } from "./collections-guests";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";

export const operations = "/account/list-operations";
type Operation = Readonly<{ operationId: string; revision: number; sendRevision: number | null }>;
type Of<Value> = (side: Side) => Value;
type Step = "confirm" | "begin-send" | "apply";

export const operationOf =
  (answers: Answers): Of<Operation> =>
  (side) =>
    answers[side].json<Operation>();

export const draft = (change: Readonly<Record<string, unknown>> = {}) => ({
  product: plain(5),
  trackedQuantity: 2,
  sourceSurface: "search",
  ...change,
});
const onto = (listId: string = lists.recovery) => ({ kind: "existing", listId });

export function recoverySteps({ compare, at }: Bench) {
  const prepare = (body: unknown = draft(), caller: CallerName = "recovery"): Ask =>
    at(operations, caller, { method: "POST", body });
  const step =
    (operation: Of<Operation>, name: Step, body?: unknown, caller: CallerName = "recovery"): Of<Ask> =>
    (side) => {
      const { operationId, revision, sendRevision } = operation(side);
      return at(`${operations}/${operationId}/${name}`, caller, {
        method: "POST",
        body: body ?? {
          revision: name === "apply" ? sendRevision : revision,
          ...(name === "confirm" ? { destination: onto() } : {}),
        },
      });
    };
  const read =
    (operation: Of<Operation>, caller: CallerName = "recovery"): Of<Ask> =>
    (side) =>
      at(`${operations}/${operation(side).operationId}`, caller);
  /** Prepared, confirmed and marked as sent: everything but the line itself. */
  const sent = async (name: string, change: Readonly<Record<string, unknown>> = {}, destination: unknown = onto()) => {
    const prepared = operationOf(await compare.same(`${name}: prepared`, 201, prepare(draft(change))));
    const confirmed = operationOf(
      await compare.same(`${name}: confirmed`, 200, step(prepared, "confirm", { revision: 0, destination })),
    );
    return operationOf(await compare.same(`${name}: sending`, 200, step(confirmed, "begin-send")));
  };
  return { prepare, step, read, sent };
}

/** Additions that survive a caller who lost the answer. */
export async function recovery(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const body of ["{", "null", "[]", "1"])
    await compare.same(`the body ${body} while it is off`, 400, at(operations, "recovery", { method: "POST", body }));
  for (const side of sides)
    await databases.on(side, "collections").query(
      `UPDATE collections_anonymous_owner_activation
          SET activated_at = '2026-12-01T00:00:00Z', gate_packet_sha256 = $1, floor_commit = $2`,
      ["0".repeat(64), "0".repeat(40)],
    );
  await compare.same("no operations", 200, at(operations, "recovery"));
  await compare.same("no such operation", 200, at(`${operations}/${id("slo", 901)}`, "recovery"));
  await compare.same("an id that is none", 200, at(`${operations}/anything`, "recovery"));

  await inOrder(bench);
  await drafts(bench);
  await outcomes(bench);
  await reserved(bench);
  await many(bench);
}

async function inOrder(bench: Bench) {
  const { compare } = bench;
  const { prepare, step, read, sent } = recoverySteps(bench);
  const prepared = operationOf(await compare.same("prepared", 201, prepare()));
  await compare.same("prepared, read", 200, read(prepared));
  await compare.same("prepared, read by another account", 200, read(prepared, "owner"));
  await compare.same("sent before it was confirmed", 409, step(prepared, "begin-send"));
  await compare.same("applied before it was sent", 409, step(prepared, "apply", { revision: 0 }));
  for (const [name, status, body] of [
    ["another revision", 409, { revision: 1, destination: onto() }],
    ["a revision that is a text", 409, { revision: "0", destination: onto() }],
    ["no revision", 409, { destination: onto() }],
    ["no destination", 400, { revision: 0 }],
    ["another revision and no destination", 400, { revision: 1 }],
    ["a destination of another kind", 400, { revision: 0, destination: { kind: "any", listId: lists.recovery } }],
    ["no such list", 404, { revision: 0, destination: onto(id("svl", 901)) }],
    ["another account's list", 400, { revision: 0, destination: onto(lists.stranger) }],
    ["an empty list id", 400, { revision: 0, destination: onto("") }],
    ["no whole list id", 400, { revision: 0, destination: onto("svl_1") }],
    ["an id of another kind", 400, { revision: 0, destination: onto(id("sll", 10)) }],
    ["a new list with no whole id", 400, { revision: 0, destination: { ...newList(40), listId: "svl_40" } }],
    [
      "a new list with no whole command id",
      400,
      { revision: 0, destination: { ...newList(40), createCommandId: "slc_40" } },
    ],
    ["a blank title", 400, { revision: 0, destination: newList(40, " ") }],
    ["a title with NUL", 400, { revision: 0, destination: newList(40, "Binder\u0000") }],
    ["null", 400, "null"],
    ["a list", 400, "[]"],
    ["half a body", 400, "{"],
    ["nothing", 400, ""],
  ] as const)
    await compare.same(`confirmed with ${name}`, status, step(prepared, "confirm", body));
  await compare.same("confirmed by another account", 404, step(prepared, "confirm", undefined, "owner"));
  const confirmed = operationOf(await compare.same("confirmed", 200, step(prepared, "confirm")));
  await compare.same("confirmed again", 200, step(confirmed, "confirm"));
  await compare.same(
    "confirmed for another list",
    409,
    step(confirmed, "confirm", { revision: 1, destination: newList(41) }),
  );
  await compare.same("sent with an old revision", 409, step(prepared, "begin-send"));
  await compare.same("sent by another account", 404, step(confirmed, "begin-send", undefined, "owner"));
  const sending = operationOf(await compare.same("sending", 200, step(confirmed, "begin-send")));
  await compare.same("sending, read", 200, read(sending));
  await compare.same("sent twice", 409, step(sending, "begin-send"));
  await compare.same("applied with another revision", 409, step(sending, "apply", { revision: 1 }));
  await compare.same("applied with no revision", 409, step(sending, "apply", {}));
  await compare.same("applied with half a body", 400, step(sending, "apply", "{"));
  await compare.same("applied by another account", 404, step(sending, "apply", undefined, "owner"));
  await compare.same("applied", 200, step(sending, "apply"));
  await compare.same("applied again", 200, step(sending, "apply"));
  await compare.same("applied again at the other host", 200, step(sending, "apply"), { door: "back" });
  await compare.same("applied, read", 200, read(sending));
  await compare.same("applied, then confirmed", 409, step(sending, "confirm"));

  // Every step at the other host than the one before.
  let door: Door = "back";
  const turn = () => {
    door = door === "back" ? "front" : "back";
    return { door };
  };
  const one = operationOf(
    await compare.same("in turns: prepared", 201, prepare(draft({ trackedQuantity: 1 })), turn()),
  );
  const two = operationOf(await compare.same("in turns: confirmed", 200, step(one, "confirm"), turn()));
  const three = operationOf(await compare.same("in turns: sending", 200, step(two, "begin-send"), turn()));
  await compare.same("in turns: applied", 200, step(three, "apply"), turn());
  await compare.same("in turns: applied again", 200, step(three, "apply"), turn());
  await compare.same("in turns: read", 200, read(three), turn());

  const other = await sent("for the other host");
  await compare.same("applied at the other host", 200, step(other, "apply"), { door: "back" });
  await compare.same("applied at the other host, read here", 200, read(other));
}

async function drafts(bench: Bench) {
  const { compare } = bench;
  const { prepare } = recoverySteps(bench);
  const card = configured({ condition: options.nearMint, finish: options.matte });
  await compare.same(
    "drafted with options in another order",
    201,
    prepare(draft({ product: { ...card, selectedOptions: [...card.selectedOptions].reverse() } })),
  );
  await compare.same("drafted with another key", 201, prepare(draft({ status: "applied", product: plain(6) })));
  const item = (catalogItemId: string) => ({ ...plain(1), catalogItemId, productId: `${catalogItemId}::` });
  for (const [name, status, change] of [
    ["an archived item", 400, { product: item(items.archived) }],
    ["no such item", 400, { product: item(items.missing) }],
    ["a draft item", 400, { product: item(items.draft) }],
    ["an item without its Blueprint", 400, { product: item(items.withoutBlueprint) }],
    ["rules nobody can read", 400, { product: item(items.unreadableRules) }],
    ["options that do not fit", 400, { product: configured({ condition: options.nearMint }) }],
    ["no Product", 400, { product: null }],
    ["an id with NUL", 400, { product: item("cat_\u0000") }],
    ["a quantity that is a text", 400, { trackedQuantity: "2" }],
    ["no quantity", 400, { trackedQuantity: undefined }],
    ["half a card", 400, { trackedQuantity: 1.5 }],
    ["too many", 400, { trackedQuantity: 1_000_001 }],
    ["another surface", 400, { sourceSurface: "home" }],
  ] as const)
    await compare.same(`drafted with ${name}`, status, prepare(draft(change)));
  for (const body of ["", "{", "null", "[]", "1", "{}"])
    await compare.same(`drafted with the body ${body}`, 400, prepare(body));
}

/** What an application comes to besides one more line. */
async function outcomes(bench: Bench) {
  const { compare, databases } = bench;
  const { prepare, step, read, sent } = recoverySteps(bench);

  const made = await sent("a new list", { product: plain(7) }, newList(42, " From recovery "));
  await compare.same("a new list: applied", 200, step(made, "apply"));
  await compare.same("a new list: applied again", 200, step(made, "apply"));
  await compare.same("a new list: read", 200, read(made));

  const refused = await sent("more than a line may hold", { product: plain(1), trackedQuantity: 1_000_000 });
  await compare.same("more than a line may hold: applied", 200, step(refused, "apply"));
  await compare.same("more than a line may hold: applied again", 200, step(refused, "apply"));
  await compare.same("more than a line may hold: read", 200, read(refused));

  const expire = async (operation: Of<Operation>) => {
    for (const side of sides)
      await databases
        .on(side, "collections")
        .query(
          "UPDATE collections_saved_list_operations SET expires_at = '2026-12-20T00:00:00Z' WHERE operation_id = $1",
          [operation(side).operationId],
        );
  };
  const prepared = operationOf(await compare.same("late: prepared", 201, prepare()));
  await expire(prepared);
  await compare.same("late: read", 200, read(prepared));
  await compare.same("late: confirmed", 410, step(prepared, "confirm"));
  const confirmed = operationOf(await compare.same("late to be sent: prepared", 201, prepare()));
  const later = operationOf(await compare.same("late to be sent: confirmed", 200, step(confirmed, "confirm")));
  await expire(later);
  await compare.same("late to be sent", 410, step(later, "begin-send"));
  const sending = await sent("late to be applied");
  await expire(sending);
  await compare.same("late to be applied", 410, step(sending, "apply"));
  await compare.same("late to be applied, read", 200, read(sending));
  await expire(made);
  // Preparing anything settles what is due: the applied one is forgotten, the others have expired.
  await compare.same("prepared after some were due", 201, prepare());
  for (const [name, operation] of [
    ["prepared", prepared],
    ["confirmed", later],
    ["sent", sending],
    ["applied", made],
  ] as const)
    await compare.same(`settled: ${name}`, 200, read(operation));
  await compare.same("settled: applied late", 410, step(sending, "apply"));
}

/** A guest's addition becomes an operation of the account they signed in to. */
async function reserved(bench: Bench) {
  const { compare, at } = bench;
  const { step, read } = recoverySteps(bench);
  const guest = "anon_recovers";
  const reserve =
    (
      intent: Of<string>,
      change: Readonly<Record<string, unknown>> = {},
      name = guest,
      caller: CallerName = "recovery",
    ) =>
    (side: Side) =>
      at(`${operations}/anonymous`, caller, {
        method: "POST",
        headers: { [guestHeader]: name },
        body: { intentId: intent(side), destination: onto(), trackedQuantity: 3, ...change },
      });
  const intent = intentOf(await compare.same("kept to recover", 201, keep(bench, guest, { product: plain(8) })));
  await compare.same("reserved for another guest", 404, reserve(intent, {}, "anon_somebody"));
  await compare.same("reserved for a guest of another kind", 400, reserve(intent, {}, "guest"));
  await compare.same(
    "reserved with an id nobody has",
    404,
    reserve(() => id("sli", 901)),
  );
  await compare.same("reserved with no id", 400, reserve(intent, { intentId: undefined }));
  await compare.same("reserved with a quantity that is a text", 400, reserve(intent, { trackedQuantity: "3" }));
  await compare.same("reserved with no destination", 400, reserve(intent, { destination: undefined }));
  await compare.same("reserved with no whole list id", 400, reserve(intent, { destination: onto("svl_1") }));
  await compare.same(
    "reserved for a new list with no whole command id",
    400,
    reserve(intent, { destination: { ...newList(43), createCommandId: "slc_43" } }),
  );
  await compare.same(
    "reserved with an id nobody has and no destination",
    400,
    reserve(() => id("sli", 901), { destination: undefined }),
  );
  await compare.same("reserved for no such list", 404, reserve(intent, { destination: onto(id("svl", 901)) }));
  const row = operationOf(await compare.same("reserved", 201, reserve(intent)));
  await compare.same("reserved again", 201, reserve(intent));
  await compare.same("reserved again at the other host", 201, reserve(intent), { door: "back" });
  await compare.same("reserved again for another quantity", 409, reserve(intent, { trackedQuantity: 4 }));
  await compare.same("reserved again for another list", 409, reserve(intent, { destination: newList(43) }));
  await compare.same("reserved by another account", 409, reserve(intent, {}, guest, "owner"));
  await compare.same("prepared while reserved", 200, (side) =>
    at(`/account/saved-list-intents/${intent(side)}`, "recovery", { headers: { [guestHeader]: guest } }),
  );
  const sending = operationOf(await compare.same("reserved: sending", 200, step(row, "begin-send")));
  await compare.same("reserved: applied", 200, step(sending, "apply"));
  await compare.same("reserved: applied again", 200, step(sending, "apply"));
  await compare.same("reserved: read", 200, read(sending));

  await compare.same(
    "reserved: claimed long ago",
    409,
    reserve(() => guests.legacyClaimed, {}, guests.legacy),
  );
  await compare.same(
    "reserved: expired long ago",
    409,
    reserve(() => guests.legacyExpired, {}, guests.legacy),
  );
  const refused = intentOf(await compare.same("kept to be refused", 201, keep(bench, guest, { product: plain(1) })));
  const tooMany = operationOf(
    await compare.same("reserved: too many", 201, reserve(refused, { trackedQuantity: 1_000_000 })),
  );
  const tooManySent = operationOf(await compare.same("reserved: too many, sending", 200, step(tooMany, "begin-send")));
  await compare.same("reserved: too many, applied", 200, step(tooManySent, "apply"));
}

/** More operations than a page holds, up to the hundred that may wait. */
async function many(bench: Bench) {
  const { compare, at } = bench;
  const { prepare } = recoverySteps(bench);
  let waiting = 0;
  for (; waiting < 100; waiting += 1) {
    const { typescript, native } = await compare.ask(
      prepare(draft({ product: plain(9), trackedQuantity: waiting + 1 })),
    );
    if (typescript.status !== native.status)
      compare.note(`operation ${waiting}`, `${typescript.status} is ${native.status}`);
    if (native.status !== 201) break;
  }
  compare.note("waiting operations", waiting > 80 && waiting < 100 ? null : `the limit came after ${waiting} more`);
  await compare.same("one too many", 409, prepare());

  let cursor: Of<string | null> = () => null;
  let page = 0;
  do {
    const from = cursor;
    page += 1;
    const answers = await compare.same(`page ${page} of the operations`, 200, (side) =>
      at(`${operations}${from(side) === null ? "" : `?cursor=${from(side)}`}`, "recovery"),
    );
    cursor = (side) => answers[side].json<Readonly<{ nextCursor: string | null }>>().nextCursor;
  } while (cursor("native") !== null && cursor("typescript") !== null && page < 10);
  compare.note("pages of the operations", cursor("native") === null && page > 5 ? null : `ended at page ${page}`);

  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const time = "2026-12-01T00:00:00.000Z";
  await compare.same("an empty cursor", 200, at(`${operations}?cursor=`, "recovery"));
  await compare.same(
    "a cursor from before them all",
    200,
    at(`${operations}?cursor=${encoded([time, "slo_"])}`, "recovery"),
  );
  for (const wrong of [
    "nonsense",
    encoded(null),
    encoded({}),
    encoded([time]),
    encoded([time, ""]),
    encoded([time, " slo"]),
    encoded([time, "slo_\u0000"]),
    encoded([time, 1]),
    encoded(["2026-12-01", "slo_"]),
    encoded(["0999-12-01T00:00:00.000Z", "slo_"]),
    encoded(["+010000-01-01T00:00:00.000Z", "slo_"]),
    encoded(["-000001-01-01T00:00:00.000Z", "slo_"]),
    encoded([time, "slo_", 1]),
  ])
    await compare.same(`the cursor ${wrong}`, 400, at(`${operations}?cursor=${wrong}`, "recovery"));
}
