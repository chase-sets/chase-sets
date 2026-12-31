import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Answer, Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { acted, item, odd, report, theirWords } from "./platform-operations-fixtures";
import { align, crowd, dies, gaps, leaves, stored } from "./platform-operations-feedback";
import { operator, paths, type Line } from "./platform-operations-reads";
import { ago, day, hour } from "./times";
import { deaths, times } from "./writes";

type Told = Readonly<{ id: string; recordedAt: string }>;
type Kind = "listing" | "review" | "account-profile";
type Wish = Readonly<{ action: string; note?: string | null }>;
type Named = Readonly<{ key?: string | undefined; seen?: string | undefined }>;
/** What was reported: its path below the queue. */
type Target = `${string}/${string}`;

const context = "platform-operations";
const none = '"none"';
const dismiss: Wish = { action: "dismiss" };

/** How many were reported and acted on here. Each has a number of its own. */
let made = 0;
const next = () => (made += 1);
const key = () => id("rca", next());

const post = ({ at }: Bench, path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}) =>
  at(path, operator, { method: "POST", headers, ...(body === undefined ? {} : { body }) });
const act = (bench: Bench, target: Target, body: unknown, { key, seen }: Named = {}) =>
  post(bench, `${paths.reported}/${target}/actions`, body, {
    ...(key === undefined ? {} : { "Idempotency-Key": key }),
    ...(seen === undefined ? {} : { "If-Match": seen }),
  });
const take = (bench: Bench, target: Target) => post(bench, `${paths.reported}/${target}/acknowledge`);

const reported = "2026-12-01T10:00:00.000Z";

/** Something of its own that somebody reported, and nobody has looked at. */
async function queued({ databases }: Bench, kind: Kind = "listing", change: Line = {}): Promise<Target> {
  const target = id(({ listing: "lst", review: "rvw", "account-profile": "acc" } as const)[kind], 9_000 + next());
  const row = item(target, {
    target_type: kind,
    target_owner_account_id: null,
    first_reported_at: reported,
    response_started_at: reported,
    ...change,
  });
  for (const side of sides)
    await insert(databases.on(side, context), "platform_operations_reported_content_queue_pages", row);
  return `${kind}/${target}`;
}

/** What each side says is so of the one it told. */
function told(bench: Bench, name: string, { native }: Readonly<{ native: Answer }>, right: Line) {
  const is = native.json<Line>();
  for (const [part, value] of Object.entries(right)) expected(bench, `${name}: ${part}`, native, () => is[part], value);
}

/** Nothing is stored for what cannot be done, and the reason is the same. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  const [listing, review, account] = [
    await queued(bench),
    await queued(bench, "review"),
    await queued(bench, "account-profile"),
  ];
  const before = await stored(bench);
  const refused = async (name: string, reason: string, ask: Parameters<typeof compare.same>[2]) => {
    const { native } = await compare.same(name, 400, ask);
    expected(bench, name, native, () => native.json<{ error: Line }>().error.reason, reason);
  };
  for (const body of [undefined, "", "{", "null", [], '"dismiss"', 7, {}])
    await refused(`an action that is ${JSON.stringify(body)}`, "invalid-request", act(bench, listing, body));
  for (const body of [
    { action: null },
    { action: ["dismiss"] },
    { action: "dismiss", note: 1 },
    { action: "dismiss", note: false },
    { action: "dismiss", more: null },
    { action: "nothing", note: [] },
  ])
    await refused(`an action that is ${JSON.stringify(body)}`, "invalid-request", act(bench, listing, body));
  for (const action of ["nothing", " dismiss", "Dismiss", "", "toString", "__proto__"])
    await refused(`the action ${JSON.stringify(action)}`, "unknown-action", act(bench, listing, { action }));
  for (const named of ["", "rca_1", id("rsk", 1), id("rca", 1).toLowerCase(), `${id("rca", 1)}, ${id("rca", 1)}`])
    await refused(`the id ${named}`, "invalid-request", act(bench, listing, dismiss, { key: named }));
  for (const seen of [
    "",
    "none",
    "*",
    'W/"none"',
    '"None"',
    '""',
    '"',
    '"none", "none"',
    '"2026-12-29"',
    '"2026-12-29T10:00Z"',
    '"2026-13-29T10:00:00Z"',
    '"2026-12-29t10:00:00Z"',
    '"+002026-12-29T10:00:00Z"',
    '"Tue, 29 Dec 2026 10:00:00 GMT"',
  ])
    await refused(`a page that showed ${seen}`, "invalid-request", act(bench, listing, dismiss, { key: key(), seen }));

  const [, target] = listing.split("/") as [string, string];
  for (const [path, action, reason] of [
    [`offer/${target}`, "dismiss", "unknown-target-type"],
    [`Listing/${target}`, "dismiss", "unknown-target-type"],
    ["toString/1", "dismiss", "unknown-target-type"],
    ["offer/%20", "nothing", "unknown-action"],
    [`listing/${target}%20`, "dismiss", "invalid-target-id"],
    ["review/%EF%BB%BF1", "withdraw-review", "invalid-target-id"],
    ["account-profile/usr_1", "dismiss", "invalid-target-id"],
    ["account-profile/acc_1.2", "unlist", "invalid-target-id"],
    [listing, "withdraw-review", "action-not-allowed"],
    [review, "unlist", "action-not-allowed"],
    [account, "contact-seller", "action-not-allowed"],
    [review, "withdraw-review", "note-required"],
    [review, "redact-review-feedback", "note-required"],
    [review, "withdraw-review-reply", "note-required"],
    [account, "redact-profile-display-name", "note-required"],
    ["listing/lst_nobody", "dismiss", "target-not-queued"],
    ["listing/lst_unreported", "unlist", "target-not-queued"],
    [`review/${target}`, "dismiss", "target-not-queued"],
    ["account-profile/acc_nobody", "dismiss", "target-not-queued"],
    [`listing/${encodeURIComponent(odd)}`, "unlist", "invalid-listing-removal-directive"],
  ] as const satisfies readonly (readonly [Target, string, string])[])
    for (const more of [{}, { key: key() }, { seen: none }] as const)
      await refused(
        `${action} of ${path} with ${Object.keys(more).join()}`,
        reason,
        act(bench, path, { action }, more),
      );
  await refused(
    "a note of spaces",
    "note-required",
    act(bench, review, { action: "withdraw-review", note: " \ufeff" }),
  );

  for (const [path, reason] of [
    ["listing/lst_nobody", "target-not-queued"],
    ["listing/lst_unreported", "target-not-queued"],
    [`offer/${target}`, "target-not-queued"],
    ["%20/%20", "target-not-queued"],
    ["listing/lst_done", "target-disposed"],
    [`listing/${acted.since}`, "target-disposed"],
  ] as const satisfies readonly (readonly [Target, string])[])
    await refused(`a look at ${path}`, reason, take(bench, path));
  await compare.same("a look at a zero", 500, take(bench, "listing/lst%00"), { relayed: true });

  // A time that JavaScript reads and nobody writes, and half of a character.
  const nobody = act(bench, "listing/lst_nobody", dismiss, { seen: '"2026-12-29 10:00:00 GMT+2 (here)"' });
  for (const [side, reason] of [
    ["typescript", "target-not-queued"],
    ["native", "invalid-request"],
  ] as const) {
    const answer = await compare.alone("a time nobody writes", side, nobody, "front", 400);
    expected(bench, `a time nobody writes, ${side}`, answer, () => answer.json<{ error: Line }>().error.reason, reason);
  }
  const half = act(bench, listing, '{"action":"dismiss","note":"\\ud83d"}');
  await compare.alone("half a character", "typescript", half, "front", 500);
  await compare.alone("half a character", "native", half, "front", 400);
  await align(bench);
  await compare.same("a note with a zero", 500, act(bench, listing, { ...dismiss, note: "a\0" }));
  await align(bench);
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
  await compare.same("what nobody acted on", 200, at(`${paths.reported}/${listing}`, operator));
}

/** Who may do something about a report. */
export async function writers(bench: Bench) {
  await everyCaller(bench, "reported-content.view", [
    ["POST", `${paths.reported}/listing/lst_nobody/actions`, 400],
    ["POST", `${paths.reported}/listing/lst_nobody/acknowledge`, 400],
  ]);
}

const wishes = {
  listing: ["dismiss", "contact-seller", "unlist", "escalate-account-suspension"],
  review: [
    "dismiss",
    "contact-seller",
    "withdraw-review",
    "redact-review-feedback",
    "withdraw-review-reply",
    "escalate-account-suspension",
  ],
  "account-profile": ["dismiss", "contact-account", "redact-profile-display-name", "escalate-account-suspension"],
} as const satisfies Readonly<Record<Kind, readonly string[]>>;

/** The position of the last event of the native side. */
export const last = async ({ databases }: Bench) => {
  const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
  return Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
};

/** One host answers for what the other did, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, at } = bench;
  const all = Object.entries(wishes).flatMap(([kind, actions]) =>
    actions.map((action) => [kind as Kind, action] as const),
  );
  for (const [n, [kind, action]] of all.entries()) {
    const [here, there]: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
    const target = await queued(bench, kind);
    const name = `${action} of a ${kind}`;
    const wish = { action, note: ` ${theirWords} ${n}\n` };
    const first = { key: key(), ...(n % 3 ? { seen: none } : {}) };
    const before = await stored(bench);
    const done = await compare.same(`${name}, ${here}`, 200, act(bench, target, wish, first), { door: here });
    told(bench, name, done, { id: first.key });
    const events = action === "unlist" ? 2 : 1;
    compare.note(name, (await stored(bench)) === before + events ? null : "stored something else");
    for (const door of [there, here]) {
      const again = act(bench, target, { note: wish.note.trim(), action }, { ...first, seen: none });
      const { typescript, native } = await compare.same(`${name} again, ${door}`, 200, again, { door });
      for (const [side, answer] of [
        ["typescript", typescript],
        ["native", native],
      ] as const)
        compare.note(`${name} again, ${door}, ${side}`, answer.text === done[side].text ? null : "is another one");
      for (const [what, other] of [
        ["another note", { action, note: "Another." }],
        [
          "another action",
          { action: action === "dismiss" ? "escalate-account-suspension" : "dismiss", note: wish.note },
        ],
      ] as const) {
        const { native } = await compare.same(`${name} with ${what}, ${door}`, 400, act(bench, target, other, first), {
          door,
        });
        const reason = () => native.json<{ error: Line }>().error.reason;
        expected(bench, `${name} with ${what}, ${door}`, native, reason, "action-id-reused");
      }
      // Its page was drawn before this one.
      const late = act(bench, target, { action: "dismiss" }, { key: key(), seen: none });
      await compare.same(`${name} from an old page, ${door}`, 409, late, { door });
      await compare.same(`a look after ${name}, ${door}`, 400, take(bench, target), { door });
    }
    const page = `${paths.reported}/${target}`;
    const position = await last(bench);
    const read = after(bench, page, { [context]: position }, operator);
    if (n < 2) await compare.same(`the page before it knows of ${name}`, 503, read);
    await bench.sync();
    const shown = await compare.same(`the page after ${name}`, 200, read);
    told(bench, `the page after ${name}`, shown, { last_action: action, response_open: false });
    if (n < 2)
      await compare.same(
        "the page before what comes next",
        503,
        after(bench, page, { [context]: position + 1 }, operator),
      );

    // The page names what it showed as it reads it, or as the answer told it.
    const { recordedAt } = done.native.json<Told>();
    const at = (side: Side, n: number) =>
      n % 2 ? done[side].json<Told>().recordedAt : String(shown[side].json<Line>().last_action_at);
    const more = key();
    await compare.same(
      `one more after ${name}`,
      200,
      (side) => act(bench, target, { action: "dismiss" }, { key: more, seen: `"${at(side, n)}"` }),
      { door: there },
    );
    await compare.same(
      `one from the page before that, after ${name}`,
      409,
      (side) => act(bench, target, { action: "dismiss" }, { seen: `"${at(side, n + 1)}"` }),
      { door: here },
    );
    compare.note(name, Date.parse(recordedAt) > Date.now() - hour ? null : "was recorded long ago");
    // Without an id each is one of its own, and without a page none is too late.
    for (const door of [here, there])
      await compare.same(`one without a page after ${name}, ${door}`, 200, act(bench, target, dismiss), { door });
  }
  await bench.sync();
  for (const query of ["", "?status=dismissed", "?attentionOnly=true"])
    await compare.same(`the queue ${query} after all that`, 200, at(`${paths.reported}${query}`, operator));
}

/** Somebody looks at a report, once for each time it was reported anew. */
export async function taken(bench: Bench) {
  const { compare, at, databases } = bench;
  const twice = async (name: string, target: Target, [here, there]: readonly [Door, Door]) => {
    const before = await stored(bench);
    const first = await compare.same(`a look at ${name}, ${here}`, 200, take(bench, target), { door: here });
    for (const door of [there, here]) {
      const again = await compare.same(`one more look at ${name}, ${door}`, 200, take(bench, target), { door });
      compare.note(`one more look at ${name}, ${door}`, again.native.text === first.native.text ? null : "is another");
    }
    compare.note(`a look at ${name}`, (await stored(bench)) === before + 1 ? null : "is not stored once");
    return first;
  };
  for (const [n, kind] of (["listing", "review", "account-profile", "listing"] as const).entries()) {
    const doors: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
    const target = await queued(bench, kind);
    await twice(`a ${kind}, ${doors[0]}`, target, doors);
    await bench.sync();
    const page = await compare.same(
      `the page of a ${kind} somebody looked at`,
      200,
      at(`${paths.reported}/${target}`, operator),
    );
    expected(
      bench,
      `the page of a ${kind} somebody looked at`,
      page.native,
      () => typeof page.native.json<Line>().acknowledged_at,
      "string",
    );
    // Looked at is not yet acted on.
    await compare.same("an action after a look", 200, act(bench, target, dismiss, { key: key(), seen: none }));
    await bench.sync();
    // It is reported again, after the action.
    const again = new Date(Date.now() + (n + 1) * hour).toISOString();
    const reports = JSON.stringify([report(2, { submittedAt: again })]);
    for (const side of sides)
      await databases.on(side, context).query(
        `UPDATE platform_operations_reported_content_queue_pages SET reports = reports || $3::jsonb, last_reported_at = $4,
          response_started_at = $4, response_open = true WHERE target_type || '/' || target_id = $1 AND status = $2`,
        [target, "dismissed", reports, again],
      );
    await twice(`a ${kind} that was reported again, ${doors[1]}`, target, [doors[1], doors[0]]);
    await bench.sync();
    await compare.same(
      `the page of a ${kind} that was reported again`,
      200,
      at(`${paths.reported}/${target}`, operator),
    );
  }
  await twice("one that was acted on before it was reported", `listing/${acted.before}`, ["front", "back"]);
  const unstarted = await queued(bench, "listing", { response_started_at: null, first_reported_at: ago(day) });
  await twice("one from before there was a policy", unstarted, ["back", "front"]);
  await bench.sync();
}

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** Somebody else has what an action needs, for a moment or for longer. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const other = key();
  const beside =
    (target: Target, kind: string, payload: Readonly<Record<string, JsonValue>>) =>
    (client: PgPoolClient, side: Side) => {
      const [targetType, targetId] = target.split("/") as [string, string];
      const streamId = `platform-operations.reported-content-${targetType}-${targetId}`;
      return createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: "no_stream",
          context: audit,
          events: [
            {
              eventType: `platform-operations.reported-content.${kind}`,
              payload: { targetType, targetId, operatorUserId: id("usr", 9), ...payload },
            },
          ],
        },
      ]);
    };
  const now = new Date().toISOString();
  const action = { actionId: other, action: "dismiss", note: null, recordedAt: now };
  const look = { startedAt: reported, acknowledgedAt: now };
  for (const [name, [kind, payload], status, ask] of [
    [
      "an action behind another",
      ["action-recorded", action],
      409,
      (target) => act(bench, target, dismiss, { key: key(), seen: none }),
    ],
    [
      "the same action behind itself",
      ["action-recorded", action],
      200,
      (target) => act(bench, target, dismiss, { key: other, seen: none }),
    ],
    [
      "an action behind a look",
      ["acknowledged", look],
      200,
      (target) => act(bench, target, dismiss, { key: key(), seen: none }),
    ],
    ["an action without a page", ["action-recorded", action], 200, (target) => act(bench, target, dismiss)],
    ["a look behind another", ["acknowledged", look], 200, (target) => take(bench, target)],
    ["a look behind an action", ["action-recorded", action], 400, (target) => take(bench, target)],
  ] as const satisfies readonly (readonly [
    string,
    readonly [string, Readonly<Record<string, JsonValue>>],
    number,
    (target: Target) => ReturnType<typeof take>,
  ])[]) {
    const target = await queued(bench);
    const asked = ask(target);
    await held.blocking(
      bench,
      beside(target, kind, payload),
      async (release) => {
        const answer = compare.same(name, status, asked);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
  }
  await bench.sync();
}

/** The host dies before or while an action is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const kinds = deaths("platform-operations.reported-content.listing-removal-directed");
  const unlist = async () => act(bench, await queued(bench), { action: "unlist" }, { key: key(), seen: none });
  const again = async (name: string, ask: ReturnType<typeof act>, more: number) => {
    const before = await stored(bench);
    for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 200, ask, { door });
    compare.note(name, (await stored(bench)) === before + more ? null : "did not store it once");
  };
  for (const death of kinds) {
    const ask = await unlist();
    await dies(bench, death, ask, 500);
    await again(`an action after a death at ${death[0]}`, ask, death[2] ? 0 : 2);
  }
  const ask = await unlist();
  await leaves(bench, kinds[0][1], ask, 2);
  await again("the action of a caller who left", ask, 0);
  await bench.sync();
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  for (let round = 0; round < 3; round += 1) {
    const one = act(bench, await queued(bench), { action: "unlist" }, { key: key(), seen: none });
    const same = await crowd(
      bench,
      "one action many times",
      [200],
      times(() => one),
      () => 2,
    );
    bench.compare.note(
      "one action many times",
      new Set(same.map(({ text }) => text)).size === 1 ? null : "is told as many",
    );
    const page = await queued(bench);
    await crowd(
      bench,
      "many actions from one page",
      [200, 409],
      times(() => act(bench, page, dismiss, { key: key(), seen: none })),
      () => 1,
    );
    const free = await queued(bench);
    await crowd(
      bench,
      "many actions without a page",
      [200],
      times(() => act(bench, free, dismiss)),
      (done) => done,
    );
    const look = take(bench, await queued(bench));
    const looks = await crowd(
      bench,
      "many who look at once",
      [200],
      times(() => look),
      () => 1,
    );
    bench.compare.note(
      "many who look at once",
      new Set(looks.map(({ text }) => text)).size === 1 ? null : "is told as many",
    );
  }
  await gaps(bench);
  await bench.sync();
}
