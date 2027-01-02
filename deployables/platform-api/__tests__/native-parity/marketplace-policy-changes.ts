import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import { everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { readable, type Answer, type Answers, type AskOf } from "./compare";
import type { Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { contextOf } from "./marketplace-histories";
import { everywhere } from "./marketplace-offer-changes";
import { evidencePolicy, gate, gateKey } from "./marketplace-policies";
import { align, context, events, last, refused, says, storing, tell, whyNot } from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import { expected } from "./payments-reads";
import * as strikes from "./marketplace-strikes";

const operator = "platform admin";
const drafts = `${evidencePolicy}/drafts`;
const rollback = (one: string) => `${evidencePolicy}/documents/${one}/rollback-draft`;
type Made = Readonly<{ id: string; policyId: string; version: number }>;

/** A window of its own for each case, so that no two of them meet. */
const during = (year: number) => ({
  effectiveFrom: `${year}-01-01T00:00:00Z`,
  effectiveUntil: `${year + 1}-01-01T00:00:00Z`,
});
const limits = (more: Row = {}): Row => ({
  maxActiveAnonymousListingDrafts: 5,
  anonymousListingDraftTtlDays: 14,
  maxListingEvidenceUploadBytes: 1_048_576,
  ...more,
});
const good = (year: number, more: Row = {}) => limits({ ...during(year), ...more });
const post = ({ at }: Bench, body: unknown) => at(gate, operator, { method: "POST", body });
const put = ({ at }: Bench, one: string, body: unknown) => at(`${gate}/${one}`, operator, { method: "PUT", body });
const draft = ({ at }: Bench, body: unknown) => at(drafts, operator, { method: "POST", body });
const back = ({ at }: Bench, one: string) => at(rollback(one), operator, { method: "POST" });

/** Who may change either policy. */
export async function writers(bench: Bench) {
  await everyCaller(bench, "platform-policy.manage", [
    ["POST", gate, 400],
    ["PUT", `${gate}/pol_nobody`, 400],
  ]);
  await everyCaller(bench, "listing-evidence-policy.draft", [
    ["POST", drafts, 400],
    ["POST", rollback("pol_nobody"), 400],
  ]);
}

/** It has no text and no number. */
const odd = { toString: 1 };

/** Limits that are none are refused, and so is what the rules of every policy refuse. */
export async function gateRefusals(bench: Bench) {
  const { compare } = bench;
  const there = await compare.same("limits to look at", 201, post(bench, good(2_040)));
  await bench.sync();
  const own: AskOf = (side) => put(bench, there[side].json<Made>().id, good(2_040));
  await storing(bench, "limits that are not set", 0, async () => {
    for (const [what, ask] of [
      ["made", (body: unknown) => post(bench, body)],
      [
        "changed",
        (body: unknown): AskOf =>
          (side) =>
            put(bench, there[side].json<Made>().id, body),
      ],
    ] as const) {
      for (const [n, part] of [
        ...[0, -1, 1_001, 1.5, "", null, undefined, [], false, "1e4"].map((value) => ({
          maxActiveAnonymousListingDrafts: value,
        })),
        { anonymousListingDraftTtlDays: 366 },
        { maxListingEvidenceUploadBytes: 104_857_601 },
        { maxListingEvidenceCount: 201 },
        { maxListingEvidenceCount: "" },
        { maxListingEvidenceTotalBytes: 1_073_741_825 },
        { evidenceGarbageCollectionSafeDelayHours: 8_761 },
        // It is not looked at when the limits themselves are none.
        { maxListingEvidenceCount: 0, effectiveFrom: "soon", status: "x" },
      ].entries())
        await refused(bench, `limits ${what} with ${n}`, "listing_gate_policy_invalid", ask(good(2_041, part)));
      for (const body of ["[]", '"x"', "7", "{}", "", "{", "null"])
        await refused(bench, `limits ${what} of ${body}`, whyNot(body, "listing_gate_policy_invalid"), ask(body));
      for (const part of [
        ...["ten", {}, [1, 2], "Infinity"].map((value) => ({
          maxActiveAnonymousListingDrafts: 0,
          maxListingEvidenceCount: value,
        })),
        { effectiveFrom: "soon" },
        { effectiveFrom: "" },
        { effectiveFrom: "2041-02-30T00:00:00Z" },
        { effectiveUntil: "later" },
        { effectiveUntil: "2041-01-01T00:00:00Z" },
      ])
        await refused(
          bench,
          `limits ${what} with ${JSON.stringify(part)}`,
          "listing_gate_policy_invalid",
          ask(good(2_041, part)),
        );
      for (const part of [
        { maxListingEvidenceCount: odd },
        { maxActiveAnonymousListingDrafts: 0, evidenceGarbageCollectionSafeDelayHours: odd },
      ])
        await compare.same(`limits ${what} with ${JSON.stringify(part)}`, 500, ask(good(2_041, part)));
    }
    const invalid = "listing_gate_policy_invalid";
    await refused(bench, "two limits at one time", invalid, post(bench, good(2_040, { effectiveUntil: null })));
    for (const none of ["pol_nobody", "%F0%9F%90%89", id("pol", 1)])
      await refused(bench, `limits of ${none}`, invalid, put(bench, none, good(2_041)));
    await compare.same("limits with a zero", 500, put(bench, "pol%00", good(2_041)), { relayed: true });
  });
  await compare.same("limits that are set again", 200, own);
  await align(bench);
}

/** One host sets, changes and ends what the other did. */
export async function gateChanges(bench: Bench) {
  const { compare } = bench;
  await bench.sync();
  const made = await compare.same("limits made in front", 201, post(bench, good(2_050)));
  const change =
    (answers: Answers, body: unknown): AskOf =>
    (side) =>
      put(bench, answers[side].json<Made>().id, body);
  for (const [n, [name, body]] of (
    [
      ["the same", good(2_050)],
      ["as text", good(2_050, { maxListingEvidenceCount: " 0x10 ", anonymousListingDraftTtlDays: [7] })],
      ["with nothing said of some", good(2_050, { maxListingEvidenceTotalBytes: null, note: "is left out" })],
      ["ended", good(2_050, { status: "inactive", effectiveUntil: " " })],
      ["in no known state", good(2_050, { status: "Inactive" })],
    ] as const
  ).entries()) {
    const door = n % 2 ? "front" : "back";
    // What was ended is in force again only when its page shows it as it is.
    if (name === "in no known state") await bench.sync();
    const { native } = await compare.same(`limits ${name}`, 200, change(made, body), { door });
    expected(bench, `limits ${name}`, native, () => native.json<Made>().version, n + 2);
  }
  await bench.sync();
  // Two that only touch do not meet, and one that is not in force meets nothing.
  await compare.same("the limits of the year after", 201, post(bench, good(2_051)), { door: "back" });
  await compare.same("limits that are not in force", 201, post(bench, good(2_050, { status: "inactive" })));
  await compare.same("limits in the same year", 400, post(bench, good(2_050)));
  await compare.same("limits from now on", 201, post(bench, limits({ status: "inactive", effectiveUntil: 5 })));

  // From now on, in force at once, and changed.
  const current = await compare.same("limits in force", 201, post(bench, limits({ effectiveUntil: "2039-01-01" })));
  const more = limits({ effectiveUntil: "2039-01-01", maxListingEvidenceCount: 7 });
  await compare.same("limits in force that change", 200, change(current, more), { door: "back" });
  // Whoever reads what was just changed waits for it, by the name of this context.
  const position = await last(bench);
  const read = (side: Side) => {
    const ask = after(bench, gate, { [context]: position }, operator);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: context } };
  };
  await compare.same("the limits before their page", 503, read);
  await bench.sync();
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const { native } = await compare.same("the limits at last", 200, read);
  const told = native.json<Row & { history: readonly unknown[]; value: Row }>();
  const entries = (value: Row) => Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1));
  // What is left out has its usual value.
  const usual = { maxListingEvidenceTotalBytes: 62_914_560, evidenceGarbageCollectionSafeDelayHours: 168 };
  expected(bench, "the limits at last", native, () => [told.source, told.history.length, entries(told.value)], [
    "policy",
    2,
    entries({ ...limits({ maxListingEvidenceCount: 7 }), ...usual }),
  ]);
  await everywhere(bench, "UPDATE platform_policy_documents SET status = 'inactive' WHERE policy_key = $1", [gateKey]);
}

const rule = (more: Row = {}): Row => ({ ruleId: "a-rule", explanationCode: "a.rule", outcome: {}, ...more });
const selecting = (selector: unknown) => rule({ selector });
const asking = (outcome: unknown) => rule({ outcome });
const option = (dimensionId: unknown, optionId: unknown) => ({ dimensionId, optionId });
const slot = (slotId: unknown, viewKind: unknown, more: Row = {}) => ({ slotId, viewKind, ...more });
const digits = (minimumDigits: unknown, maximumDigits: unknown) => ({ minimumDigits, maximumDigits });
const noText = "Cannot convert object to primitive value";

/** One rule, and what is said of it. */
const wrong: readonly (readonly [unknown, string])[] = [
  ["x", "rules[0] must be an object."],
  [null, "rules[0] must be an object."],
  [[], "rules[0] must be an object."],
  [{}, "rules[0].outcome must be an object."],
  [asking([]), "rules[0].outcome must be an object."],
  [asking({ sellerTrust: "x" }), "rules[0].outcome.sellerTrust must be an object."],
  [asking({ sellerTrust: { satisfaction: "all" } }), "rules[0].outcome.sellerTrust.satisfaction must be 'any'."],
  [
    asking({ sellerTrust: { minimumReviewCount: -1 } }),
    "rules[0].outcome.sellerTrust.minimumReviewCount must be a whole number from 0 to 1000000.",
  ],
  [
    asking({ sellerTrust: { acceptedBadgeKeys: "new" } }),
    "rules[0].outcome.sellerTrust.acceptedBadgeKeys must be a list.",
  ],
  [asking({ sellerTrust: {} }), "rules[0].outcome.sellerTrust needs a positive review threshold or an accepted badge."],
  [asking({ certificateNumber: 7 }), "rules[0].outcome.certificateNumber must be an object."],
  [
    asking({ certificateNumber: {} }),
    "rules[0].outcome.certificateNumber.minimumDigits must be a whole number from 1 to 32.",
  ],
  [
    asking({ certificateNumber: digits(3, 2) }),
    "rules[0].outcome.certificateNumber.minimumDigits cannot be greater than its maximumDigits.",
  ],
  [rule({ ruleId: null }), "rules[0].ruleId is required."],
  [rule({ ruleId: "a_rule" }), "rules[0].ruleId has an invalid format."],
  [rule({ ruleId: `a${"b".repeat(80)}` }), "rules[0].ruleId has an invalid format."],
  [rule({ ruleId: odd }), noText],
  [rule({ explanationCode: "a" }), "rules[0].explanationCode has an invalid format."],
  [rule({ priority: 1_000_001 }), "rules[0].priority must be a whole number from 0 to 1000000."],
  [rule({ priority: "", selector: 1 }), "rules[0].selector must be an object."],
  [selecting({ options: [1] }), "rules[0].selector.options[0] must be an object."],
  [selecting({ options: [option("a", null)] }), "rules[0].selector.options[0].optionId is required."],
  [selecting({ priceBand: [] }), "rules[0].selector.priceBand must be an object."],
  ...[-1, "1.234", ".5", "ten", {}, "99999999999"].map(
    (minimumAmount) =>
      [
        selecting({ priceBand: { minimumAmount } }),
        "rules[0].selector.priceBand.minimumAmount must be a non-negative decimal amount.",
      ] as const,
  ),
  [
    selecting({ priceBand: { minimumAmount: "2", maximumAmount: 2 } }),
    "rules[0].selector.priceBand maximum must be greater than its minimum.",
  ],
  [selecting({ seller: [], catalogItemIds: 1 }), "rules[0].selector.seller must be an object."],
  [selecting({ catalogItemIds: "a" }), "rules[0].selector.catalogItemIds must be a list."],
  [selecting({ categoryIds: ["a", null] }), "rules[0].selector.categoryIds entry is required."],
  [
    selecting({ seller: { minimumReviewCount: "x" } }),
    "rules[0].selector.seller.minimumReviewCount must be a whole number from 0 to 1000000.",
  ],
  [selecting({ seller: { riskLevels: {} } }), "rules[0].selector.seller.riskLevels must be a list."],
  [asking({ minimumPhotoCount: 101 }), "rules[0].outcome.minimumPhotoCount must be a whole number from 0 to 100."],
  [asking({ requiredSlots: [slot("f", "front")] }), "rules[0].outcome.requiredSlots[0].slotId has an invalid format."],
  [asking({ requiredSlots: [slot("front", "")] }), "rules[0].outcome.requiredSlots[0].viewKind is required."],
  [
    asking({ requiredSlots: [slot("front", "front", { maximumAgeHours: 87_601 })] }),
    "rules[0].outcome.requiredSlots[0].maximumAgeHours must be a whole number from 1 to 87600.",
  ],
  [
    asking({ certificateNumber: digits(1, 2) }),
    "Rule 'a-rule' sets a Certificate Number Format and must select at least one Option.",
  ],
  [
    asking({ requiredSlots: [slot("front", "front"), slot("front", "front", { minimumWidthPixels: 5 })] }),
    "Evidence slot 'front' has conflicting requirements in rule 'a-rule'.",
  ],
];

/** A body that is no JSON is refused in the words of a library, and by the native host in its own. */
const anyWords = ({ text }: Answer) => readable(text.replace(/"message":.*/su, "..."));

/** What an operator asks of listings that is no policy. */
export async function draftRefusals(bench: Bench) {
  const { compare } = bench;
  await storing(bench, "drafts that are refused", 0, async () => {
    for (const body of ["", "{", '{"rules":}'])
      await compare.same(`a draft of ${body}`, 400, draft(bench, body), { told: anyWords });
    await refused(
      bench,
      "a draft of null",
      "Cannot read properties of null (reading 'policyName')",
      draft(bench, "null"),
    );
    for (const body of ["[]", "7", { rules: null }, { policyName: " \t" }])
      await refused(
        bench,
        `a draft of ${JSON.stringify(body)}`,
        "Listing Evidence Policy name is required.",
        draft(bench, body),
      );
    await refused(bench, "a draft named oddly", noText, draft(bench, { policyName: odd, rules: 1 }));
    for (const given of ["x", {}, 1])
      await refused(
        bench,
        `a draft with the rules ${JSON.stringify(given)}`,
        "Listing Evidence Policy rules must be a list.",
        draft(bench, { rules: given }),
      );
    for (const [n, [one, message]] of wrong.entries())
      await refused(bench, `a draft with rule ${n}`, message, draft(bench, { policyName: "Wrong", rules: [one] }));
    const near = asking({ requiredSlots: [slot("front", "near")] });
    const far = asking({ requiredSlots: [slot("front", "far"), slot("front", "near")] });
    await compare.same("a draft with rules at odds", 400, draft(bench, { policyName: "Wrong", rules: [near, far, 1] }));
    await compare.same(
      "a draft with three at odds",
      400,
      draft(bench, { policyName: "Wrong", rules: [near, far, near] }),
    );
    await compare.same("a draft with a zero", 400, draft(bench, { policyName: "a\0", rules: [] }));
    const much = [selecting({ productIds: Array.from({ length: 9_000 }, (_, n) => `product-${n}`) })];
    await compare.same("more than an event may hold", 400, draft(bench, { policyName: "Much", rules: much }));
  });
  // The native host knows no place for such an id among the others, and nor does whoever reads the policy.
  const strange = draft(bench, { policyName: "Strange", rules: [selecting({ options: [option("a b", "c")] })] });
  const { policyId: odds } = (
    await compare.alone("a draft of a strange option", "typescript", strange, "front", 201)
  ).json<Made>();
  // It goes again, so that both sides hold the same from here on.
  for (const table of ["event_store_events", "event_store_streams"])
    await bench.databases
      .on("typescript", context)
      .query(`DELETE FROM ${table} WHERE stream_id = $1`, [`platform-policy.document-${odds}`]);
  const { error } = (await compare.alone("a draft of a strange option", "native", strange, "front", 400)).json<{
    error: Row;
  }>();
  compare.note("a draft of a strange option", error.code === "validation_failed" ? null : `is ${String(error.code)}`);
  await align(bench);
}

/** Numbers that come one after another, the same in every run. */
function* numbers() {
  for (let seed = 7; ; seed = (seed * 48_271) % 2_147_483_647) yield seed;
}

/** Drafts of every form, and what is stored of each. */
export async function draftsMade(bench: Bench) {
  const { compare, at } = bench;
  const marks = ["a", "B", "b", "A", "a_1", "a-1", "a1", "a.1", "a:1", "Z", "10", "9", "_"];
  for (const [name, body] of [
    ["the one in force", { policyName: " Evidence ", rules }],
    ["its rules the other way", { policyName: "Evidence", rules: [...rules].reverse() }],
    ["none at all", { policyName: ["Nothing", 1], more: 1 }],
    [
      "each part as text",
      {
        policyName: 7,
        rules: [
          rule({
            ruleId: " rule-b ",
            priority: "0x10",
            selector: {
              catalogItemIds: ["b", " a ", 7, "b", "\u{1f409}", "\uffff", true],
              options: marks.flatMap((one) => [option(one, "x"), option("x", one)]),
              gradedItem: 1,
              priceBand: { minimumAmount: 0, maximumAmount: " 0012.5 " },
              seller: { minimumReviewCount: "3", badgeKeys: [["new"]], riskLevels: ["low", "high"] },
            },
            outcome: {
              minimumPhotoCount: " 2 ",
              requiredSlots: [slot("front", "front", { minimumWidthPixels: "", minimumHeightPixels: "600" })],
              sellerTrust: { minimumReviewCount: "1e2", acceptedBadgeKeys: null },
              buyerAcknowledgment: "Required",
              certificateNumber: digits("7", 10),
            },
          }),
          rule({ ruleId: "rule-a", priority: 16, selector: { priceBand: {} } }),
          asking({ requiredSlots: "x", buyerAcknowledgment: "required", certificateNumber: null }),
          rule({ ruleId: "rule1", priority: 16, selector: { options: 1, gradedItem: false } }),
        ],
      },
    ],
  ] as const) {
    const door = name.includes("text") ? "back" : "front";
    const made = await storing(bench, `a draft of ${name}`, 1, () =>
      compare.same(`a draft of ${name}`, 201, draft(bench, body), { door }),
    );
    says(bench, `a draft of ${name}`, made, { lifecycle: "draft", version: 1 });
  }
  // Rules put together of parts that are right, wrong and odd: both say the same of each.
  const next = numbers();
  const pick = <Part>(parts: readonly Part[]): Part => parts[next.next().value! % parts.length]!;
  const texts = ["a-rule", "b-rule", "c1-rule", " d-rule ", "a", null, 7, ["e-rule"]];
  const counts = [undefined, null, 0, 1, "2", "", 5.5, 200, "x", [3], true];
  const lists = [undefined, null, [], ["b", "a"], ["a", " a"], [""], "a", [1, "1"]];
  let taken = 0;
  for (let n = 0; n < 150; n += 1) {
    const one = () => ({
      ruleId: pick(texts.slice(0, n % 3 ? 4 : 8)),
      explanationCode: pick(["a.rule", "a.rule", "a.rule", "b", undefined]),
      priority: pick(n % 2 ? counts.slice(0, 5) : counts),
      selector: pick([
        undefined,
        null,
        { productIds: pick(lists), options: pick([undefined, [option("b", "a"), option("a", "a")]]) },
        { priceBand: { minimumAmount: pick(["1", 2.5, null, ""]), maximumAmount: pick(["3.10", 2, undefined]) } },
        { seller: { minimumReviewCount: pick(counts), badgeKeys: pick(lists) } },
      ]),
      outcome: {
        minimumPhotoCount: pick(counts.slice(0, 5)),
        requiredSlots: pick([undefined, [slot(pick(["front", "back"]), pick(["front", "back"]))]]),
        sellerTrust: pick([undefined, null, { minimumReviewCount: pick(counts), acceptedBadgeKeys: pick(lists) }]),
        certificateNumber: pick([undefined, undefined, null, digits(pick(counts), 9)]),
      },
    });
    const body = { policyName: `Draft ${n}`, rules: Array.from({ length: 1 + (n % 3) }, one) };
    const seen = await compare.ask(draft(bench, body));
    taken += seen.native.status === 201 ? 1 : 0;
    const same =
      seen.typescript.status === seen.native.status &&
      (seen.native.status === 201 || seen.typescript.text === seen.native.text);
    compare.note(
      `draft ${n}`,
      same ? null : `${seen.typescript.text} and ${seen.native.text} for ${JSON.stringify(body)}`,
    );
  }
  compare.note("drafts of many parts", taken > 10 && taken < 140 ? null : `${taken} of 150 were taken`);
  await bench.sync();
  const { native } = await compare.same("the drafts there are", 200, at(evidencePolicy, operator));
  const { documents } = native.json<{ documents: readonly Row[] }>();
  compare.note("the drafts there are", documents.length > 20 ? null : `are ${documents.length}`);
  await align(bench);
}

/** A draft that takes back what is in force to what was before. */
export async function rollbacks(bench: Bench) {
  const { compare } = bench;
  for (const n of [1, 2, 3, 5]) {
    const door = n % 2 ? "front" : "back";
    const made = await storing(bench, `back to document ${n}`, 1, () =>
      compare.same(`back to document ${n}`, 201, back(bench, id("pol", n)), { door }),
    );
    says(bench, `back to document ${n}`, made, { lifecycle: "draft", version: 1 });
  }
  const missing = "Listing Evidence Policy document was not found.";
  const inactive = "Rollback drafts can only be created from a retained active policy version.";
  const value = (change: Row) =>
    everywhere(bench, "UPDATE platform_policy_documents SET value = $1 WHERE document_id = $2", [
      JSON.stringify({ ...policy(rules), ...change }),
      id("pol", 2),
    ]);
  await storing(bench, "what nothing goes back to", 0, async () => {
    for (const [n, message] of [
      [4, inactive],
      [6, missing],
      [999, missing],
    ] as const)
      await refused(bench, `back to document ${n}`, message, back(bench, id("pol", n)));
    for (const [change, message] of [
      [{ lifecycle: "superseded" }, inactive],
      [{ lifecycle: "scheduled" }, "Listing Evidence Policy lifecycle is invalid."],
      [{ schemaVersion: 2 }, "Listing Evidence Policy schemaVersion must be 1."],
      [{ validation: 1 }, "Listing Evidence Policy validation must be an object."],
      [{ validation: { validatedAt: "x" } }, "Listing Evidence Policy validation hash is required."],
      [{ rules: [{ ruleId: "alone" }] }, "rules[0].outcome must be an object."],
      [{ policyName: null }, "Listing Evidence Policy name is required."],
    ] as const) {
      await value(change);
      await refused(bench, `back to ${JSON.stringify(change)}`, message, back(bench, id("pol", 2)));
    }
  });
  // One out of order is put in order.
  await value({ rules: [...rules].reverse(), schemaVersion: 1 });
  await compare.same("back to one out of order", 201, back(bench, id("pol", 2)));
  await value({ rules: [] });
  await align(bench);
  await bench.sync();
}

const revised = "platform-policy.document.revised";
let made = 100;
/** Limits of a year of their own, the same document on both sides. */
async function begun(bench: Bench) {
  const one = id("pol", (made += 1));
  const year = 2_000 + made;
  const payload = {
    documentId: one,
    policyKey: gateKey,
    contextName: context,
    schemaSummary: "{ more }",
    status: "active",
    value: limits(),
    ...during(year),
    actorUserId: id("usr", 9),
  };
  await tell(bench, `platform-policy.document-${one}`, [["platform-policy.document.created", payload]]);
  await bench.sync();
  return { one, body: good(year), payload };
}

/** Another writer, the end of a host, and many at once. */
export async function policiesTogether(bench: Bench) {
  const { compare, databases } = bench;
  // A document of another policy is refused here, and one whose history nobody writes is told to nobody.
  const other = await tellOther(bench);
  await compare.same("the limits by the document of another policy", 400, put(bench, other, good(2_099)));
  const { one: strange, body: odds } = await begun(bench);
  await tell(bench, `platform-policy.document-${strange}`, [["marketplace.parity.odd", {}]], 1);
  const ask = put(bench, strange, odds);
  await compare.same("limits with an event nobody writes", 500, ask);
  await align(bench);
  await bench.sync();
  // Its page stays behind that event, and nothing is put in force beside such a one.
  await everywhere(
    bench,
    `UPDATE platform_policy_documents SET stream_version = (SELECT current_version FROM event_store_streams
       WHERE stream_id = 'platform-policy.document-' || document_id) WHERE document_id = $1`,
    [strange],
  );

  const { one, body, payload } = await begun(bench);
  const streamId = `platform-policy.document-${one}`;
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId,
        expectedVersion: 1,
        context: contextOf(accounts.stranger),
        events: [{ eventType: revised, payload }],
      } as unknown as Parameters<
        ReturnType<typeof createPostgresEventStore>["appendToStreamsInTransaction"]
      >[1][number],
    ]);
  for (const [name, hold, status] of [
    ["behind somebody else's", beside, 400],
    ["that wait for a moment", row, 200],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`limits ${name}`, status, put(bench, one, body));
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
    await bench.sync();
  }
  const all = strikes.deaths(revised);
  for (const death of all) {
    const { one, body } = await begun(bench);
    await strikes.dies(bench, death, put(bench, one, body), 500);
    const { native } = await compare.same(`limits after a death at ${death[0]}`, 200, put(bench, one, body));
    expected(bench, `limits after a death at ${death[0]}`, native, () => native.json<Made>().version, death[2] ? 3 : 2);
  }
  const left = await begun(bench);
  await strikes.leaves(bench, all[0][1], put(bench, left.one, left.body), 1);
  await bench.sync();
}

async function tellOther(bench: Bench) {
  const one = id("pol", (made += 1));
  await tell(bench, `platform-policy.document-${one}`, [
    [
      "platform-policy.document.created",
      { documentId: one, policyKey, contextName: context, schemaSummary: "", status: "inactive", value: policy([]) },
    ],
  ]);
  return one;
}

/** Many changes at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function policyRaces(bench: Bench) {
  const { one, body } = await begun(bench);
  const before = await events(bench);
  const changes = strikes.times(() => put(bench, one, body));
  const answers = await strikes.crowd(bench, "limits changed many times", [200, 400], changes, (done) => done);
  const versions = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Made>().version);
  const inOrder = versions.sort((left, right) => left - right).every((version, n) => version === n + 2);
  bench.compare.note("versions of the limits", inOrder && (await events(bench)) > before ? null : versions.join());
  const many = strikes.times((n) => draft(bench, { policyName: `One of many ${n}`, rules }));
  await strikes.crowd(bench, "many drafts", [201], many, (done) => done);
  await strikes.gaps(bench, 1);
  await bench.sync();
}
