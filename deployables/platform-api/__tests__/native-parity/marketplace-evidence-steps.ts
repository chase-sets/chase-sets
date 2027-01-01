import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { readable, type Answer, type Answers, type AskOf, type Door } from "./compare";
import type { Side } from "./databases";
import * as held from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { contextOf } from "./marketplace-histories";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { evidencePolicy, gateKey } from "./marketplace-policies";
import { align, context, doors, refused, says, storing, tell } from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

const operator = "platform admin";
const drafts = `${evidencePolicy}/drafts`;
const created = "platform-policy.document.created";
const revised = "platform-policy.document.revised";
const at = "2026-01-01T00:00:00.000Z";

const missing = "Listing Evidence Policy document was not found.";
const notDraft = "Only an inactive Listing Evidence Policy draft can be validated.";
const notRejected = "Only a draft or validated policy version can be rejected.";
const notValidated = "The Listing Evidence Policy draft must be validated before activation.";
const activated = "This draft has already been activated.";
const notAcknowledged = "Activation requires acknowledgment of the current Policy Impact Preview.";
const noBeginning = "An explicit effective time is required before activation, for example 2026-12-28T00:00:00Z.";
const noEnd =
  "effectiveUntil must be a time after effectiveFrom, for example 2026-12-28T00:00:00Z. Leave it out for no end.";
const overtaken = "This policy was changed a moment ago. Look at it again, then repeat your change.";

type Step = "validate" | "reject" | "activate";
const steps = ["validate", "reject", "activate"] as const satisfies readonly Step[];
const ofStep = (one: string, step: Step) => `${drafts}/${one}/${step}`;
const streamOf = (one: string) => `platform-policy.document-${one}`;
const idOf = (made: Answer) => made.json<{ policyId: string }>().policyId;

/** A step of a draft that has an id of its own on each side, or of one that has the same on both. */
const take =
  ({ at }: Bench, made: Answers | string, step: Step, body?: unknown): AskOf =>
  (side) =>
    at(ofStep(typeof made === "string" ? made : idOf(made[side]), step), operator, {
      method: "POST",
      ...(body === undefined ? {} : { body }),
    });

const rule = (ruleId: string, selector: Row = {}, outcome: Row = { minimumPhotoCount: 1 }): Row => ({
  ruleId,
  explanationCode: `evidence.${ruleId}`,
  selector,
  outcome,
});
/** Rules that name nothing Marketplace would have to know. */
const plain = [
  rule("of-the-graded", { gradedItem: true }, { requiredSlots: [{ slotId: "label", viewKind: "label" }] }),
  rule("of-the-dear", { priceBand: { minimumAmount: 5 } }, { minimumPhotoCount: 4 }),
];
const others = (n: number) => [rule("of-every-one", {}, { minimumPhotoCount: n })];

const drafted = ({ compare, at }: Bench, policyName: string, rules: unknown, door: Door = "front") =>
  compare.same(`a draft of ${policyName}`, 201, at(drafts, operator, { method: "POST", body: { policyName, rules } }), {
    door,
  });

type Checked = Readonly<{
  version: number;
  policyHash: string;
  semanticDiff: Readonly<Record<string, readonly string[]>>;
  impactPreview: Readonly<{ impactedListingCount: number; sample: readonly unknown[]; previewHash: string }>;
}>;

/**
 * A draft that was checked, and the hash to put it in force with. Its own page is behind then, and no other: nothing is
 * put in force beside a document that is not shown as it is.
 */
async function validated(bench: Bench, name: string, rules: unknown, door: Door = "front") {
  await bench.sync();
  const made = await drafted(bench, name, rules, door);
  const { native } = await bench.compare.same(`${name}, checked`, 200, take(bench, made, "validate"), { door });
  const { impactPreview, policyHash } = native.json<Checked>();
  return { made, hash: impactPreview.previewHash, policyHash };
}
const from = (effectiveFrom: unknown, impactAcknowledgmentHash: unknown, more: Row = {}): Row => ({
  effectiveFrom,
  impactAcknowledgmentHash,
  ...more,
});

/** Every page has what was stored, and the TypeScript API no longer keeps what was in force before. */
export async function settled(bench: Bench) {
  await bench.sync();
  await new Promise((resolve) => setTimeout(resolve, 1_100));
}

/** Nothing was ever said of the policy. */
export async function forget(bench: Bench) {
  await bench.sync();
  for (const table of ["event_store_events", "event_store_streams"])
    await everywhere(bench, `DELETE FROM ${table} WHERE stream_id LIKE 'platform-policy.document-%'`);
  await everywhere(bench, "DELETE FROM platform_policy_document_history WHERE policy_key = $1", [policyKey]);
  await inForce(bench, policyKey, null);
  await align(bench);
}

export async function stepCallers(bench: Bench) {
  await everyCaller(bench, "listing-evidence-policy.validate", [["POST", ofStep("pol_nobody", "validate"), 400]]);
  await everyCaller(bench, "listing-evidence-policy.draft", [["POST", ofStep("pol_nobody", "reject"), 400]]);
  await everyCaller(bench, "listing-evidence-policy.activate", [["POST", ofStep("pol_nobody", "activate"), 400]]);
}

/** What is told of a draft before it is in force: what it names that nobody knows, and what it would change. */
export async function draftsChecked(bench: Bench) {
  const { compare, databases } = bench;
  // More listings than are read at a time.
  await everywhere(
    bench,
    `INSERT INTO marketplace_listing_pages SELECT (jsonb_populate_record(NULL::marketplace_listing_pages,
       to_jsonb(page) || jsonb_build_object('listing_id', 'lst_parity_' || lpad(n::text, 5, '0'), 'price_amount', (n % 40)::text))).*
     FROM (SELECT * FROM marketplace_listing_pages ORDER BY listing_id LIMIT 1) AS page, generate_series(1, 1100) AS n`,
  );
  const known = async (sql: string) =>
    (await databases.on("native", context).query<{ id: string }>(sql)).rows.map(({ id }) => id);
  const items = await known("SELECT catalog_item_id AS id FROM marketplace_catalog_items ORDER BY 1 LIMIT 3");
  const products = await known("SELECT DISTINCT product_id AS id FROM marketplace_supply_items ORDER BY 1 LIMIT 3");
  const option = (dimensionId: string, optionId: string) => ({ dimensionId, optionId });
  const right = {
    catalogItemIds: items,
    productIds: products,
    blueprintIds: [id("bpr", 1)],
    categoryIds: [id("ctg", 1), id("ctg", 2)],
    options: [option("dim_2", "opt_1")],
  };
  const each = Object.entries(right).map(([kind, value], n) => rule(`of-known-${n}`, { [kind]: value }));
  const wrong = [
    rule("of-nobody", {
      catalogItemIds: ["cat_nobody", ...items, "\u{1f409}"],
      productIds: ["prd_nobody"],
      blueprintIds: [id("bpr", 9), id("bpr", 1)],
      categoryIds: ["ctg_nobody"],
      options: [option("dim_2", "opt_nobody"), option("dim_nobody", "opt_1"), option("dim_nobody", "opt_nobody")],
    }),
    rule("of-nobody-else", { productIds: ["another", "prd_nobody"], options: [option("dim_other", "opt_nobody")] }),
  ];
  const inTheirOwnWords = rules.filter(({ ruleId }) =>
    ["of-all", "of-the-graded", "of-the-old"].includes(ruleId as string),
  );
  const seen: Checked[] = [];
  const states = [
    ["nothing", null],
    ["a policy", policy(rules)],
    ["a policy out of order", policy([...rules].reverse())],
    ["a policy without rules", policy([])],
  ] as const;
  for (const [state, value] of states) {
    await inForce(bench, policyKey, value);
    for (const [n, [name, given, status]] of (
      [
        ["no rules", [], 200],
        ["rules of what a listing is", plain, 200],
        ["rules there were", inTheirOwnWords, 200],
        ["rules of every kind", each, 200],
        ["rules of what nobody knows", wrong, 422],
      ] as const
    ).entries()) {
      const label = `${name} after ${state}`;
      const door = n % 2 ? "back" : "front";
      const made = await drafted(bench, label, given, door);
      const { native } = await storing(bench, label, status === 200 ? 1 : 0, () =>
        compare.same(label, status, take(bench, made, "validate"), { door }),
      );
      seen.push(native.json<Checked>());
    }
    await bench.sync();
  }
  const counts = seen.map(({ impactPreview }) => impactPreview.impactedListingCount);
  compare.note("listings of many pages", Math.max(...counts) > 1_000 ? null : `are ${counts.join()}`);
  compare.note("listings nothing changes for", counts.includes(0) ? null : `are ${counts.join()}`);
  const samples = seen.map(({ impactPreview }) => impactPreview.sample.length);
  compare.note("the listings that are named", Math.max(...samples) === 20 ? null : `are ${samples.join()}`);
  for (const part of ["addedRuleIds", "removedRuleIds", "changedRuleIds"])
    compare.note(`the ${part}`, seen.some(({ semanticDiff }) => semanticDiff[part]!.length > 0) ? null : "are none");

  // One that was checked may be checked again, and what is in force has to be readable.
  const made = await drafted(bench, "what is checked twice", plain);
  for (const [n, door] of (["front", "back"] as const).entries()) {
    const again = await compare.same(`checked twice, ${door}`, 200, take(bench, made, "validate"), { door });
    says(bench, `checked twice, ${door}`, again, { valid: true, version: n + 2 });
  }
  await inForce(bench, policyKey, { ...policy([]), schemaVersion: 2 });
  await storing(bench, "a draft beside a policy nobody can read", 0, () =>
    refused(
      bench,
      "a draft beside a policy nobody can read",
      "Listing Evidence Policy schemaVersion must be 1.",
      take(bench, made, "validate"),
    ),
  );
  await everywhere(bench, "DELETE FROM marketplace_listing_pages WHERE listing_id LIKE 'lst_parity_%'");
  await forget(bench);
}

let told = 0;
/** A document that says this, the same on both sides. */
async function document(bench: Bench, value: Row, more: Row = {}): Promise<string> {
  const one = id("pol", 8_000 + (told += 1));
  await tell(bench, streamOf(one), [[created, saying(one, { ...policy([]), ...value }, more)]]);
  return one;
}
const saying = (documentId: string, value: Row, more: Row = {}): Row => ({
  documentId,
  policyKey,
  contextName: context,
  schemaSummary: "parity",
  status: "inactive",
  value,
  effectiveFrom: at,
  effectiveUntil: null,
  actorUserId: id("usr", 9),
  ...more,
});

/** A body that is no JSON is refused in the words of a library, and by the native host in its own. */
const anyWords = ({ text }: Answer) => readable(text.replace(/"message":.*/su, "..."));

/** Steps a draft is not ready for, and times and hashes that are none. */
export async function stepRefusals(bench: Bench) {
  const { compare } = bench;
  await forget(bench);
  const { made, hash, policyHash } = await validated(bench, "what is put in force later", plain);
  const good = from("2041-01-01T00:00:00Z", hash);
  const checked = (hash: string) => ({ validatedAt: at, policyHash: hash, impactPreviewHash: "sha256:2" });
  const documents: readonly (readonly [string, string, readonly [string, string, string]])[] = [
    ["nobody's draft", "pol_nobody", [missing, missing, missing]],
    [
      "a draft of another policy",
      await document(bench, { lifecycle: "draft" }, { policyKey: gateKey }),
      [missing, missing, missing],
    ],
    [
      "a draft that never began",
      await document(bench, { lifecycle: "draft" }, { effectiveFrom: null }),
      [missing, missing, missing],
    ],
    [
      "a draft in force",
      await document(bench, { lifecycle: "draft" }, { status: "active" }),
      [notDraft, notRejected, notValidated],
    ],
    ["a policy out of force", await document(bench, {}), [notDraft, notRejected, notValidated]],
    ["a rejected draft", await document(bench, { lifecycle: "rejected" }), [notDraft, notRejected, notValidated]],
    ["a closed draft", await document(bench, { lifecycle: "superseded" }), [notDraft, notRejected, activated]],
    [
      "a draft nobody can read",
      await document(bench, { schemaVersion: 2 }),
      Array.from({ length: 3 }, () => "Listing Evidence Policy schemaVersion must be 1.") as [string, string, string],
    ],
  ];
  const unchecked = await drafted(bench, "what was never checked", plain);
  const [none, changed] = [
    await document(bench, { lifecycle: "validated" }),
    await document(bench, { lifecycle: "validated", validation: checked(policyHash) }),
  ];
  await storing(bench, "steps that are refused", 0, async () => {
    for (const [name, one, words] of documents)
      for (const [n, step] of steps.entries())
        for (const door of ["front", "back"] as const) {
          const ask = take(bench, one, step, step === "activate" ? good : undefined);
          await refused(bench, `${step} ${name}, ${door}`, words[n]!, ask, { door });
        }
    await refused(bench, "activate what was never checked", notValidated, take(bench, unchecked, "activate", good));
    await refused(bench, "activate what has no check", notValidated, take(bench, none, "activate", good));
    await refused(
      bench,
      "activate what changed since",
      "The draft changed after validation; validate it again.",
      take(bench, changed, "activate", good),
    );

    const ask = (body: unknown) => take(bench, made, "activate", body);
    for (const body of ["", "{", '{"effectiveFrom":}'])
      await compare.same(`activate with ${body}`, 400, ask(body), { told: anyWords });
    await refused(bench, "activate with null", "Cannot read properties of null (reading 'effectiveFrom')", ask("null"));
    for (const body of ["[]", "7", '"text"', "{}"])
      await refused(bench, `activate with ${body}`, noBeginning, ask(body));
    for (const time of ["", "soon", "2041", "2041-02-30T00:00:00Z", " 2041-01-01", 2_041, null])
      await refused(bench, `activate from ${JSON.stringify(time)}`, noBeginning, ask(from(time, "sha256:1")));
    for (const effectiveUntil of ["later", "2041-01-01T00:00:00Z", "2041-01-01T01:00:00+01:00", "2040-12-31"])
      await refused(bench, `activate until ${effectiveUntil}`, noEnd, ask({ ...good, effectiveUntil }));
    const odd = { toString: 1 };
    await refused(
      bench,
      "activate with an odd hash",
      "Cannot convert object to primitive value",
      ask(from("soon", odd)),
    );
    for (const other of ["", null, undefined, "sha256:1", ` ${hash}`, [hash, hash]])
      await refused(
        bench,
        `activate with the hash ${JSON.stringify(other)?.slice(0, 12)}`,
        notAcknowledged,
        ask(from("2041-01-01", other)),
      );
  });
  const odd = await document(bench, { lifecycle: "draft" });
  await tell(bench, streamOf(odd), [["marketplace.parity.odd", {}]], 1);
  for (const step of steps) {
    const ask = bench.at(ofStep(odd, step), operator, {
      method: "POST",
      ...(step === "activate" ? { body: good } : {}),
    });
    await compare.alone(`${step} a draft with an odd event`, "typescript", ask, "front", 400);
    await compare.alone(`${step} a draft with an odd event`, "native", ask, "front", 500);
  }
  // No page can be made of some of them.
  for (const table of ["event_store_events", "event_store_streams"])
    await everywhere(bench, `DELETE FROM ${table} WHERE stream_id LIKE 'platform-policy.document-%'`);
  await forget(bench);
}

/** One host goes on with what the other began. */
export async function draftLives(bench: Bench) {
  const { compare } = bench;
  const activate = async (
    name: string,
    { made, hash }: Awaited<ReturnType<typeof validated>>,
    body: readonly [from: string, until?: string],
    count: number,
    scheduled: boolean,
    door: Door,
  ) => {
    const asked = from(body[0], hash, body[1] === undefined ? {} : { effectiveUntil: body[1] });
    const answers = await storing(bench, name, count, () =>
      compare.same(name, 201, take(bench, made, "activate", asked), { door }),
    );
    says(bench, name, answers, { version: 1, scheduled });
    await settled(bench);
    await compare.same(`the policies after ${name}`, 200, bench.at(evidencePolicy, operator));
    return answers;
  };
  for (const [here, there] of doors) {
    await forget(bench);
    const first = await validated(bench, `the first policy, ${here}`, plain, here);
    await activate(`the first policy, ${there}`, first, ["2026-01-01T00:00:00Z"], 2, false, there);
    for (const [step, words] of [
      ["validate", notDraft],
      ["reject", notRejected],
      ["activate", activated],
    ] as const)
      await refused(
        bench,
        `${step} the first again, ${here}`,
        words,
        take(bench, first.made, step, step === "activate" ? from("2026-02-01", first.hash) : undefined),
        { door: here },
      );

    const second = await validated(bench, `the second policy, ${there}`, others(2), there);
    for (const early of ["2025-12-31", "2026-01-01T01:00:00+01:00"])
      await refused(
        bench,
        `the second from ${early}, ${here}`,
        "The new policy must start after the one it replaces, which started at 2026-01-01T00:00:00.000Z.",
        take(bench, second.made, "activate", from(early, second.hash)),
        { door: here },
      );
    const spring = ["2027-03-01T00:00:00+02:00", "2027-06-01"] as const;
    await activate(`the second policy, ${here}`, second, spring, 3, true, here);

    const third = await validated(bench, `the third policy, ${here}`, others(3), here);
    await compare.same(
      `the third in the time of the second, ${there}`,
      400,
      take(bench, third.made, "activate", from("2027-04-01", third.hash)),
      { door: there },
    );
    // The first one ends before the second already, and keeps its end.
    await activate(`the third policy, ${there}`, third, ["2027-06-01"], 2, true, there);

    // One that is in force now takes the place of the first, and the draft may be one that goes back.
    const { native } = await compare.same("the policies there are", 200, bench.at(evidencePolicy, operator));
    const { policyId } = native.json<{ current: { policyId: string } }>().current;
    const back = await compare.same(
      `back to the first, ${here}`,
      201,
      bench.at(`${evidencePolicy}/documents/${policyId}/rollback-draft`, operator, { method: "POST" }),
      { door: here },
    );
    const again = await compare.same(`back to the first, checked, ${there}`, 200, take(bench, back, "validate"), {
      door: there,
    });
    const { previewHash } = again.native.json<Checked>().impactPreview;
    const going = { made: back, hash: previewHash, policyHash: "" };
    await activate(
      `back to the first, ${here}, for a while`,
      going,
      ["2026-02-01 00:00", "2027-01-31"],
      3,
      false,
      here,
    );

    const refusing = await drafted(bench, `what is rejected, ${there}`, plain, there);
    const rejected = await storing(bench, `a draft that is rejected, ${here}`, 1, () =>
      compare.same(`a draft that is rejected, ${here}`, 200, take(bench, refusing, "reject"), { door: here }),
    );
    says(bench, `a draft that is rejected, ${here}`, rejected, { version: 2 });
    await refused(bench, `rejected again, ${there}`, notRejected, take(bench, refusing, "reject"), { door: there });
    const checked = await validated(bench, `what is rejected after it was checked, ${here}`, plain, here);
    await compare.same(`rejected after its check, ${there}`, 200, take(bench, checked.made, "reject"), { door: there });
    await settled(bench);
    await compare.same(`the policies at last, ${here}`, 200, bench.at(evidencePolicy, operator));
  }
}

/** Somebody else changes a draft, or the policy, before the pages show it or between the read and the write. */
export async function stepsHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  await forget(bench);
  const one = await validated(bench, "one of two", plain);
  const two = await validated(bench, "two of two", others(1));
  const begun = (made: Answers, hash: string, time = "2026-01-01") => take(bench, made, "activate", from(time, hash));
  await refused(bench, "one of two before the page of two", overtaken, begun(one.made, one.hash));
  await align(bench);
  await bench.sync();
  await compare.same("one of two in force", 201, begun(one.made, one.hash));
  await storing(bench, "two of two before the page of one", 0, async () => {
    for (const door of ["front", "back"] as const)
      await refused(bench, `two of two, ${door}`, overtaken, begun(two.made, two.hash, "2026-02-01"), { door });
  });
  await align(bench);
  await settled(bench);
  const second = await compare.same("two of two at last", 201, begun(two.made, two.hash, "2026-02-01"));
  await settled(bench);

  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const beside =
    (stream: (side: Side) => string, expectedVersion: number, value: Row): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      const documentId = stream(side);
      return store.appendToStreamsInTransaction(client, [
        {
          streamId: streamOf(documentId),
          expectedVersion,
          context: contextOf(accounts.platform),
          events: [{ eventType: revised, payload: saying(documentId, { ...policy([]), ...value }) }],
        } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
      ]);
    };
  const waits =
    (stream: (side: Side) => string): Hold =>
    (client, side) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamOf(stream(side))]);
  for (const step of steps) {
    const cases = [
      [
        "another change of it",
        (made: Answers, version: number) => beside((side) => idOf(made[side]), version, { lifecycle: "draft" }),
        false,
      ],
      ["a wait for it", (made: Answers) => waits((side) => idOf(made[side])), true],
      // What is in force changes only with another that is put in force.
      ...(step === "activate"
        ? ([["a change of the policy in force", () => beside((side) => idOf(second[side]), 1, {}), false]] as const)
        : []),
    ] as const;
    for (const [name, hold, isDone] of cases) {
      const label = `${step} beside ${name}`;
      const draft =
        step === "activate"
          ? await validated(bench, label, plain)
          : { made: await drafted(bench, label, plain), hash: "", policyHash: "" };
      await held.blocking(
        bench,
        hold(draft.made, step === "activate" ? 2 : 1),
        async (release) => {
          const ask = take(bench, draft.made, step, step === "activate" ? from("2026-03-01", draft.hash) : undefined);
          const answer = isDone
            ? compare.same(label, step === "activate" ? 201 : 200, ask)
            : refused(bench, label, overtaken, ask);
          await held.waiting(bench, context);
          await release();
          await answer;
        },
        context,
      );
      await align(bench);
      // The policy that was in force is so no more, and what comes next needs one that is.
      if (step === "activate" && isDone) {
        await settled(bench);
        const { native, typescript } = await compare.same("the policies then", 200, bench.at(evidencePolicy, operator));
        const now = (answer: Answer) => answer.json<{ current: { policyId: string } }>().current.policyId;
        const isNew = now(native) !== idOf(second.native) && now(typescript) !== idOf(second.typescript);
        compare.note(label, isNew ? null : "left the one before in force");
        await forget(bench);
        const next = await validated(bench, "the next policy", others(4));
        Object.assign(second, await compare.same("the next policy in force", 201, begun(next.made, next.hash)));
        await settled(bench);
      }
    }
  }
}

/** The host dies while a step is stored, or when all of it is, and a caller leaves before the answer. */
export async function stepsBroken(bench: Bench) {
  const { compare } = bench;
  await forget(bench);
  const first = await validated(bench, "what is in force first", others(1));
  await compare.same(
    "what is in force first",
    201,
    take(bench, first.made, "activate", from("2026-01-01", first.hash)),
  );
  await settled(bench);
  let month = 1;
  for (const [n, death] of strikes.deaths(revised).entries()) {
    const made = await drafted(bench, `what dies at ${death[0]}`, others(n + 5));
    await strikes.dies(bench, death, take(bench, made, "validate"), 500);
    const again = await compare.same(`checked after a death at ${death[0]}`, 200, take(bench, made, "validate"));
    says(bench, `checked after a death at ${death[0]}`, again, { version: death[2] ? 3 : 2 });
  }
  for (const [n, death] of strikes.deaths(created).entries()) {
    const { made, hash } = await validated(bench, `what is not in force at ${death[0]}`, others(n + 7));
    const ask = take(bench, made, "activate", from(`2026-0${(month += 1)}-01`, hash));
    await strikes.dies(bench, death, ask, 400, 201);
    if (death[2]) await refused(bench, `in force after a death at ${death[0]}`, activated, ask);
    else await compare.same(`in force after a death at ${death[0]}`, 201, ask);
    await settled(bench);
  }
  const left = await validated(bench, "what its operator leaves", others(9));
  const ask = take(bench, left.made, "activate", from(`2026-0${(month += 1)}-01`, left.hash));
  const [atEvent] = strikes.deaths(created);
  await strikes.leaves(bench, atEvent[1], (ask as (side: Side) => ReturnType<Bench["at"]>)("native"), 3, 201);
  await settled(bench);
  await compare.same("the policies after all that", 200, bench.at(evidencePolicy, operator));
}

export async function stepsStored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["platform_policy_documents", "created_at, document_id"],
    ["platform_policy_document_history", "history_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/listing-evidence-policy/drafts/{id}/validate"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function stepRaces(bench: Bench) {
  await forget(bench);
  const askOf = (made: Answers, step: Step, body?: unknown) => {
    const ask = bench.at(ofStep(idOf(made.native), step), operator, {
      method: "POST",
      ...(body === undefined ? {} : { body }),
    });
    return strikes.times(() => ask);
  };
  const { made, hash } = await validated(bench, "what many put in force", plain);
  const [other, another] = [
    await validated(bench, "what others put in force", others(1)),
    await drafted(bench, "what many reject", plain),
  ];
  const checks = askOf(await drafted(bench, "what many check", plain), "validate");
  await strikes.crowd(bench, "one draft checked many times", [200, 400], checks, (done) => done);
  await strikes.crowd(bench, "one draft rejected many times", [200, 400], askOf(another, "reject"), () => 1);
  await bench.sync();
  // Two drafts and twelve operators, and one policy in force.
  const asks = [
    ...askOf(made, "activate", from("2026-01-01", hash)),
    ...askOf(other.made, "activate", from("2026-01-01", other.hash)),
  ];
  const answers = await strikes.crowd(bench, "two policies at once", [201, 400], asks, () => 2);
  const inForceNow = answers.filter(({ status }) => status === 201).length;
  bench.compare.note("policies in force at once", inForceNow === 1 ? null : `are ${inForceNow}`);
  await strikes.gaps(bench, 1);
  await bench.sync();
}
