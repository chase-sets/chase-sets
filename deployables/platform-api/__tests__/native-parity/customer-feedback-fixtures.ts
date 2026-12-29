import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as customerFeedbackModule } from "@chase-sets/customer-feedback";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** How many events each context has that Customer Feedback follows, without the later ones of its own. Auth has its own. */
export const noted = {
  identity: 1,
  discovery: 1,
  fulfillment: 1,
  payments: 1,
  settlement: 1,
  "platform-operations": 1,
  marketplace: 1,
  inventory: 1,
  notifications: 1,
  "customer-feedback": 2,
} as const;

/** What a customer wrote, which no log and no answer may hold. */
export const theirWords = "Très déçu 🐉 'really' \\ \"quietly\"";

/** The moment the figures are asked for, on a Sunday. */
export const asOf = "2026-12-20T12:00:00.000Z";
const at = (before: number, micros = "") =>
  new Date(Date.parse(asOf) - before).toISOString().replace(/\.(\d{3})Z$/u, `.$1${micros}Z`);

const survey = { survey_kind: "transactional-csat", survey_version: "csat.v1", question_version: "csat.q.v1" } as const;
const outcomes = ["order.delivered", "offer.accepted", "payout.completed", "support.request-resolved"] as const;
const roles = ["buyer", "seller", "account", "visitor"] as const;
export const invitation = (n: number) => id("csi", n);

/** What happened to one of many invitations, and what each of some is special for. */
function happened(n: number) {
  const eligible = n * 0.9 * day + 5 * hour;
  const presented = n % 4 === 3 ? null : eligible - 2 * hour - n * 1_000;
  const submitted = presented === null || n % 3 === 2 ? null : presented - n * 37_100;
  return {
    eligible_at: at(eligible, "123"),
    issued_at: at(eligible - hour),
    presented_at: presented === null ? null : at(presented),
    submitted_at: submitted === null ? null : at(submitted, "9"),
    dismissed_at: submitted === null && n % 2 === 0 ? at(eligible - 3 * hour) : null,
    expired_at: n % 5 === 0 ? at(eligible - 4 * hour) : null,
    rating: submitted === null ? null : 1 + (n % 5),
  };
}
export const many = 60;
const usual = Array.from({ length: many }, (_, n) => ({
  n: n + 1,
  outcome: outcomes[n % 4]!,
  role: roles[(n * 7) % 4]!,
  ...happened(n + 1),
}));

type Fact = Readonly<Partial<ReturnType<typeof happened>>>;
const none = {
  eligible_at: null,
  issued_at: null,
  presented_at: null,
  submitted_at: null,
  dismissed_at: null,
  expired_at: null,
  rating: null,
} as const;
const fact = (n: number, change: Row): Row => ({
  invitation_id: invitation(n),
  ...survey,
  outcome_code: outcomes[0],
  customer_role: roles[0],
  ...none,
  last_global_position: n,
  last_event_recorded_at: at(0),
  ...change,
});
const week = 7 * day;
const odd: readonly Fact[] = [
  // Sent back before it was presented, and without having been.
  { presented_at: at(hour), submitted_at: at(2 * hour), rating: 5 },
  { submitted_at: at(3 * hour), rating: 1 },
  // Both within one second, the wrong way round.
  { presented_at: at(4 * hour - 900), submitted_at: at(4 * hour - 100), rating: 4 },
  { presented_at: at(5 * hour - 100), submitted_at: at(5 * hour - 900), rating: 4 },
  // Rated nothing.
  { presented_at: at(6 * hour), submitted_at: at(6 * hour - 1_000) },
  // At the edges of the week and of all that is told, and just before them.
  { presented_at: at(week), submitted_at: at(week), rating: 3 },
  { presented_at: at(week + 1), submitted_at: at(week + 1), rating: 3 },
  { presented_at: at(week + 1_000), submitted_at: at(week + 1_000), rating: 3 },
  { eligible_at: at(1), presented_at: at(1), submitted_at: at(1), rating: 2 },
  { eligible_at: at(0), presented_at: at(minute), submitted_at: at(0), rating: 2 },
  { presented_at: at(31 * day), submitted_at: at(29 * day), rating: 5 },
  // Never sent back, as far as anyone can tell.
  { presented_at: at(7 * hour), submitted_at: "infinity", rating: 5 },
];
const factRows: readonly Row[] = [
  ...usual.map(({ n, outcome, role, ...rest }) => fact(n, { outcome_code: outcome, customer_role: role, ...rest })),
  ...odd.map((change, index) => fact(100 + index, change)),
  fact(120, { ...happened(1), survey_version: "csat.v2" }),
  fact(121, { ...happened(1), survey_kind: null }),
  fact(122, { ...happened(2), outcome_code: null, customer_role: null }),
];

const states = ["eligible", "issued", "presented", "submitted", "dismissed", "expired", "revoked"] as const;
const asked = (invitationId: string, change: Row): Row => ({
  invitation_id: invitationId,
  stream_id: `customer-feedback.csat-invitation-${invitationId}`,
  state: "eligible",
  ...survey,
  outcome_code: outcomes[0],
  source_context: "ordering",
  source_entity_type: "order",
  source_entity_id: id("ord", 1),
  outcome_occurred_at: at(40 * day),
  outcome_idempotency_key: `outcome-${invitationId}`,
  subject_account_id: accounts.owner,
  subject_kind: roles[0],
  comment: theirWords,
  eligible_at: at(0),
  ...change,
});
/** Of one time, and told apart by the order of their ids alone. */
export const alike = ["csi_b", "csi_B", "csi_a", "csi_ä"] as const;
const invitationRows: readonly Row[] = [
  ...usual.map(({ n, outcome, role, ...rest }) =>
    asked(invitation(n), {
      ...rest,
      outcome_code: outcome,
      subject_kind: role,
      state: states[n % states.length],
      follow_up_consent: [true, false, null][n % 3],
    }),
  ),
  ...alike.map((one) => asked(one, { eligible_at: at(3 * day, "5"), survey_version: "csat.v2" })),
  asked("csi_first", { eligible_at: "0044-03-15 12:00:00+00 BC" }),
  asked("csi_last", { eligible_at: "infinity", issued_at: "-infinity", rating: 5 }),
];

export const caseId = (n: number) => id("fbcase", n);
const other = id("usr", 77);
export const owners = { one: id("usr", 9), other, nobody: "" } as const;
const oneCase = (n: number, change: Row): Row => ({
  case_id: caseId(n),
  stream_id: `customer-feedback.feedback-case-${n}`,
  invitation_id: invitation(200 + n),
  ...survey,
  rating: 1 + (n % 5),
  submission_idempotency_key: `submission-${n}`,
  submitted_at: ago(4 * day),
  open_reason: "low-score",
  status: "new",
  priority: "normal",
  consent_status: "granted",
  consent_version: "v1",
  follow_up_status: "not-requested",
  opened_at: ago(hour),
  ...change,
});
const micros = (time: string, digits: string) => time.replace("456Z", `${digits}Z`);
/** Cases, by what is special about each. */
export const cases = {
  untaken: 1,
  fresh: 2,
  due: 3,
  dueLater: 4,
  raised: 5,
  raisedBefore: 6,
  closed: 7,
  raisedTwice: 8,
  takenEarly: 9,
  ofNobody: 10,
} as const;
const caseRows: readonly Row[] = [
  oneCase(cases.untaken, { priority: "urgent", opened_at: ago(2 * hour) }),
  oneCase(cases.fresh, { priority: "urgent", opened_at: ago(minute), follow_up_delivery_status: "sent" }),
  oneCase(cases.due, {
    status: "triaged",
    priority: "high",
    owner_id: owners.one,
    opened_at: ago(3 * day),
    triaged_at: micros(ago(3 * day - 90 * minute), "459"),
    due_at: ago(day),
    follow_up_delivery_status: "suppressed",
    follow_up_channel: "sms",
  }),
  oneCase(cases.dueLater, {
    status: "triaged",
    owner_id: owners.other,
    opened_at: ago(3 * day),
    triaged_at: ago(2 * day),
    due_at: ago(-9 * day),
    follow_up_delivery_status: "failed",
  }),
  oneCase(cases.raised, { priority: "low", opened_at: ago(3 * day), follow_up_channel: "web" }),
  oneCase(cases.raisedBefore, { opened_at: ago(9 * day), follow_up_delivery_status: "pending" }),
  oneCase(cases.closed, {
    status: "closed",
    opened_at: ago(8 * day),
    triaged_at: ago(7 * day),
    closed_at: micros(ago(6 * day), "001"),
    follow_up_delivery_status: "no-recipient",
  }),
  oneCase(cases.raisedTwice, { priority: "urgent", opened_at: ago(5 * hour), owner_id: owners.other }),
  oneCase(cases.takenEarly, {
    status: "actioned",
    opened_at: ago(5 * day),
    triaged_at: ago(6 * day),
    closed_at: ago(4 * day),
  }),
  oneCase(cases.ofNobody, { priority: "high", opened_at: ago(2 * day), owner_id: owners.nobody }),
];

const raised = (attentionId: string, n: number, change: Row): Row => ({
  attention_id: attentionId,
  case_id: caseId(n),
  state: "active",
  reason: "low-score",
  rule_version: "low-score-v1",
  rating: 2,
  priority: "normal",
  opened_at: ago(hour),
  triage_due_at: ago(-23 * hour),
  ...change,
});
const attentionRows: readonly Row[] = [
  // Its priority is not that of the case by now, and neither is its deadline.
  raised("att_low", cases.raised, {
    priority: "low",
    opened_at: micros(ago(3 * day), "000"),
    triage_due_at: ago(-5 * day),
    delivery_status: "failed",
    delivery_reference: "Zustellung 🐉",
    delivery_reported_at: ago(2 * day),
  }),
  raised("att_before", cases.raisedBefore, { state: "resolved", opened_at: ago(9 * day), delivery_status: "sent" }),
  raised("att_closed", cases.closed, { opened_at: ago(8 * day), triaged_at: ago(7 * day), closed_at: ago(6 * day) }),
  // Of one priority and one deadline, and told apart by the order of their ids alone.
  ...["att_b", "att_B", "att_a", "att_ä"].map((one) =>
    raised(one, cases.raisedTwice, {
      reason: "reopened",
      priority: "urgent",
      owner_id: owners.other,
      opened_at: ago(5 * hour),
      triage_due_at: ago(4 * hour),
      delivery_status: "sent",
    }),
  ),
  raised("att_early", cases.takenEarly, { opened_at: ago(5 * day), triaged_at: ago(6 * day), due_at: ago(3 * day) }),
  raised("att_later", cases.dueLater, { triaged_at: ago(minute), due_at: ago(-day), delivery_status: "no-recipient" }),
  // Of no case.
  raised("att_none", 99, { priority: "urgent", opened_at: ago(10 * day), delivery_status: "suppressed" }),
];

const digest = (n: number, status: string, end: string): Row => ({
  digest_id: `digest_${n}`,
  window_start: ago(9 * day),
  window_end: end,
  group_key: "team:support",
  item_count: n,
  capped: false,
  status,
  requested_at: ago(8 * day),
});
const digestRows: readonly Row[] = [
  digest(1, "pending", ago(3 * day)),
  digest(2, "sent", ago(2 * day)),
  digest(3, "retry-exhausted", ago(4 * day)),
  digest(4, "failed", ago(5 * day)),
];

/** The projection the figures come from, and until when it was run. */
export const projected = {
  projector_name: "customer-feedback-csat-analytics-projection",
  last_global_position: 1,
  updated_at: at(10 * minute, "789"),
} as const;

/** A case the projections have not seen yet, which is only in the events. */
async function openCase(pool: Parameters<typeof customerFeedbackModule.createServices>[0]) {
  const { cases: runtime } = customerFeedbackModule.createServices(pool, {});
  const context = {
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
  } as unknown as EventStoreContext;
  const actor = { actorId: id("usr", 9), authority: "manage-feedback-cases" } as const;
  const invitationId = invitation(300);
  type Submission = Parameters<typeof runtime.openFromSubmission>[0]["submission"];
  const submission = {
    eventSchemaVersion: 1,
    invitationId,
    subjectAccountId: accounts.owner,
    surveyVersion: { surveyKind: "transactional-csat", surveyVersion: "csat.v1", questionVersion: "csat.q.v1" },
    rating: 1,
    comment: theirWords,
    followUpConsent: true,
    followUpConsentVersion: "feedback-follow-up-v1",
    followUpConsentStatement: "Chase Sets may contact me about this feedback response.",
    followUpConsentAt: ago(2 * day),
    followUpConsentSubjectAccountId: accounts.owner,
    followUpConsentPurpose: "case-specific-follow-up",
    followUpConsentApplicability: "this-response-only",
    submissionIdempotencyKey: "submission-300",
    submittedAt: ago(2 * day),
  } as unknown as Submission;
  const { caseId: opened } = await runtime.openFromSubmission({ submission, openReason: "low-score", actor }, context);
  await runtime.commandHandler({
    streamId: `customer-feedback.feedback-case-${createHash("sha256").update(invitationId).digest("hex")}`,
    command: { type: "TriageFeedbackCase", actor, actedAt: ago(day) },
    context,
  });
  return opened;
}

/** The case that is only in the events. The seed says which it is. */
export const opened = { caseId: "" };

export async function seedCustomerFeedback(urls: ContextUrls): Promise<Fixture> {
  const { pools, close } = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
    const db = pools["customer-feedback"]!;
    for (const [table, rows] of [
      ["customer_feedback_csat_analytics_facts", factRows],
      ["customer_feedback_csat_invitations", invitationRows],
      ["customer_feedback_feedback_cases", caseRows],
      ["customer_feedback_case_attention", attentionRows],
      ["customer_feedback_attention_digest_runs", digestRows],
    ] as const)
      for (const row of rows) await insert(db, table, row);
    await insert(db, "event_projection_checkpoints", projected);
    for (const [source, count] of Object.entries(noted) as [keyof typeof noted, number][])
      await noteEvents(pools[source]!, source, count);
    opened.caseId = await openCase(db);
    return { callers, secrets: [...tokens, theirWords] };
  } finally {
    await close();
  }
}
