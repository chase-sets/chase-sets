import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PlatformOperationsServices } from "@chase-sets/platform-operations/server";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import {
  caseRows,
  caseWords,
  disputeRows,
  orderRows,
  returnRows,
  shipmentRows,
} from "./platform-operations-case-fixtures";
import { seedMembers } from "./settlement-members";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** How many events each other context has that Platform Operations follows. */
export const noted = {
  identity: 1,
  "commercial-terms": 1,
  marketplace: 1,
  payments: 1,
  ordering: 1,
  inventory: 1,
  fulfillment: 1,
} as const;

/** What people wrote, which no log may hold. */
export const theirWords = "Très déçu 🐉 'really' \\ \"quietly\"";
export const reporter = "account:acc_reporter";
const at = (before: number, digits: string) => ago(before).replace("456Z", `${digits}Z`);

export const report = (n: number, change: Row = {}): Row => ({
  reportId: `rpt_${n}`,
  reporterKey: reporter,
  reporterKind: "account",
  reporterAccountId: "acc_reporter",
  reason: "counterfeit",
  details: theirWords,
  submittedAt: "2026-12-01T10:00:00.000Z",
  ...change,
});

export const item = (targetId: string, change: Row = {}): Row => ({
  target_type: "listing",
  target_id: targetId,
  target_owner_account_id: accounts.owner,
  status: "needs-review",
  report_count: 1,
  reasons: [{ reason: "counterfeit", count: 1 }],
  reports: [report(1)],
  first_reported_at: ago(3 * day),
  last_reported_at: ago(2 * day),
  updated_at: at(2 * day, "000"),
  severity: "standard",
  policy_revision: "reported-content-v1",
  response_started_at: ago(3 * day),
  acknowledge_due_at: ago(-2 * day),
  disposition_due_at: ago(-5 * day),
  accountable_role: "Trust operator",
  ...change,
});
/** Due at one time, and told apart by the order of their ids alone. */
export const alike = ["lst_b", "lst_B", "lst_a", "lst_ä"] as const;
/** One whose id has all a path has to escape. */
export const odd = "lst_1/é? %41+&";
export const acted = { before: "lst_acted_before", since: "lst_acted_since" } as const;
const evidence = '{"z": 1.50, "10": 0.1, "2": 1e3, "a": [null, true, {"ß": "\\u0001"}], "count": 12}';
const reportedRows: readonly Row[] = [
  item("lst_late", {
    severity: "high",
    acknowledge_due_at: ago(hour),
    report_count: 3,
    reasons: [
      { reason: "counterfeit", count: 2 },
      { reason: "other", count: 1 },
    ],
    reports: [
      report(1),
      report(2, { reporterKey: "visitor:v1", reporterKind: "visitor", details: null }),
      report(3),
      { reportId: "rpt_4" },
      {},
    ],
  }),
  item("lst_grave", { severity: "critical", acknowledged_at: at(day, "100"), status: "auto-unlisted" }),
  item("lst_undisposed", {
    disposition_due_at: ago(minute),
    acknowledged_at: ago(2 * day),
    target_owner_account_id: accounts.stranger,
  }),
  item("lst_no_policy", {
    policy_revision: null,
    severity: null,
    response_started_at: null,
    acknowledge_due_at: null,
    disposition_due_at: null,
    accountable_role: null,
    target_owner_account_id: null,
    reports: [],
  }),
  item("lst_no_rule", { policy_code: "policy-incomplete", severity: "standard", reports: {} }),
  item("lst_no_severity", { severity: null, acknowledge_due_at: null }),
  item("lst_done", {
    severity: "critical",
    response_open: false,
    status: "manually-unlisted",
    acknowledge_due_at: ago(day),
    last_action: "unlist",
    last_action_at: ago(hour),
    last_action_note: theirWords,
    last_action_by_user_id: id("usr", 9),
    auto_unlisted_at: ago(2 * hour),
    auto_unlist_report_id: "rpt_1",
    auto_unlist_threshold: 3,
  }),
  item("lst_unreported", { report_count: 0, reasons: [], reports: [], severity: "critical" }),
  item(odd, { severity: "high" }),
  item(accounts.stranger, { target_type: "account-profile", status: "profile-display-name-redacted" }),
  item("lst_late", { target_type: "review", acknowledge_due_at: ago(-day) }),
  ...alike.map((one) => item(one, { target_type: "review", status: "dismissed", acknowledge_due_at: ago(-day) })),
  item(acted.since, { severity: "high", target_owner_account_id: null }),
  item(acted.before, { severity: "high", target_owner_account_id: null, response_started_at: ago(-day) }),
];

export const alert = (alertId: string, kind: string, change: Row = {}): Row => ({
  alert_id: alertId,
  account_id: `acc_of_${alertId}`,
  alert_kind: kind,
  status: "needs-review",
  severity: "medium",
  evidence,
  threshold: { count: 5, windowHours: 24 },
  first_triggered_at: ago(4 * day),
  last_triggered_at: ago(day),
  updated_at: ago(day),
  ...change,
});
export const alertId = "rsk 1/é";
const alertRows: readonly Row[] = [
  alert(alertId, "chargeback-velocity", { severity: "high", manual_payout_review_candidate: true }),
  // Within one second, and written with more and fewer digits.
  alert("rsk_none", "review-velocity", { last_triggered_at: "2026-12-01T10:00:00Z" }),
  alert("rsk_half", "review-velocity", { last_triggered_at: "2026-12-01T10:00:00.5Z" }),
  alert("rsk_some", "review-velocity", { last_triggered_at: "2026-12-01T10:00:00.050000Z" }),
  ...["rsk_b", "rsk_B", "rsk_a", "rsk_ä"].map((one) => alert(one, "new-seller-listing-velocity")),
  alert("rsk_done", "young-buyer-spend-velocity", {
    status: "acknowledged",
    severity: "high",
    manual_payout_review_candidate: true,
    last_action: "acknowledge",
    last_action_at: at(hour, "120"),
    last_action_note: theirWords,
    last_action_by_user_id: id("usr", 9),
  }),
  alert("rsk_held", "chargeback-velocity", {
    status: "manual-payout-review-requested",
    evidence: "{}",
    threshold: "[]",
  }),
];

const topics = ["ease-of-use", "pricing-fees", "checkout-payment", "other"] as const;
const workflows = ["checkout-payment", "offer-submit", "offer-accept"] as const;
export const many = 60;
export const said = (n: number) => id("pfb", n);
const statement = (n: number, change: Row = {}): Row => ({
  feedback_id: said(n),
  user_id: id("usr", 1),
  account_id: accounts.stranger,
  rating: 1 + (n % 5),
  topic: topics[n % topics.length],
  comment: n % 3 === 0 ? theirWords : null,
  follow_up_consent: n % 2 === 0,
  workflow: workflows[n % workflows.length],
  source_route_path: "/account/purchases",
  status: n % 7 === 0 ? "reviewed" : n % 11 === 0 ? "archived" : "new",
  submitted_at: ago((40 + n) * day),
  updated_at: ago(n * hour),
  ...change,
});
/** What the owner's account said of one offer long ago, and of nothing in particular of late and long ago. */
export const about = "off_1";
const statementRows: readonly Row[] = [
  ...Array.from({ length: many }, (_, n) => statement(n + 1)),
  statement(101, {
    account_id: accounts.owner,
    workflow: "offer-accept",
    related_entity_key: `offer:${about}`,
    related_entities: [{ type: "offer", id: about }],
    submitted_at: ago(400 * day),
    reviewed_by_user_id: id("usr", 9),
    reviewed_at: at(day, "120"),
    archived_by_user_id: id("usr", 9),
    archived_at: ago(hour),
    status: "archived",
    operator_notes: [
      { noteId: "pfn_1", body: theirWords, recordedByUserId: id("usr", 9), recordedAt: "2026-12-01T10:00:00.000Z" },
    ],
  }),
  statement(102, { account_id: accounts.owner, workflow: "offer-submit", submitted_at: ago(30 * day - hour) }),
  statement(103, { account_id: accounts.owner, workflow: "listing-publish", submitted_at: ago(30 * day + hour) }),
  // Within one second, and written with more and fewer digits.
  ...["", ".5", ".05"].map((digits, n) => statement(110 + n, { submitted_at: `2026-01-01T00:00:00${digits}Z` })),
  // At one time, and told apart by the order of their ids alone.
  ...["pfb_b", "pfb_B", "pfb_a", "pfb_ä"].map((one) =>
    statement(120, { feedback_id: one, submitted_at: "2026-01-02T00:00:00Z" }),
  ),
];
const snoozed = (n: number, workflow: string, change: Row = {}): Row => ({
  prompt_id: `pfp-${n}`,
  user_id: id("usr", 1),
  account_id: accounts.owner,
  workflow,
  source_route_path: "/",
  dismissed_at: ago(day),
  snoozed_until: ago(-6 * day),
  updated_at: ago(day),
  ...change,
});
const snoozedRows: readonly Row[] = [
  snoozed(1, "inventory-create"),
  snoozed(2, "inventory-adjust", { snoozed_until: ago(minute) }),
  snoozed(3, "offer-accept", { related_entity_key: "offer:off_2" }),
  snoozed(4, "listing-update", { related_entity_key: "listing:lst_1" }),
  snoozed(5, "checkout-payment", { account_id: accounts.stranger }),
];

const change = (documentId: string, kind: string, extra: Row): Row => ({
  document_id: documentId,
  document_kind: kind,
  label: `Label of ${documentId}`,
  status: "active",
  effective_from: ago(-day),
  updated_at: ago(day),
  ...extra,
});
const soon = "2099-01-01T00:00:00Z";
const changeRows: readonly Row[] = [
  change("cts 1/é", "schedule", {}),
  change("cts_since", "schedule", { effective_from: ago(minute) }),
  change("cts_off", "schedule", { status: "inactive" }),
  ...["b", "B", "a", "ä"].map((one) => change(`cts_${one}`, "schedule", { effective_from: soon, label: "One label" })),
  ...["b", "B", "a", "ä"].map((one) => change(`cts_of_${one}`, "schedule", { effective_from: soon, label: one })),
  change("cta_ends", "agreement", { effective_from: ago(day), effective_until: ago(-9 * day), account_id: "acc_1" }),
  change("cta_endless", "agreement", { effective_from: ago(day) }),
  change("cta_later", "agreement", { effective_until: ago(-9 * day) }),
  change("cta_ended", "agreement", { effective_from: ago(3 * day), effective_until: ago(day) }),
  change("cta_never", "agreement", { effective_from: "-infinity", effective_until: "infinity" }),
];

const run = (n: number, extra: Row = {}): Row => ({
  reconciliation_run_id: `gmvrec_${n}`,
  year_month: `${2020 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`,
  tape_gmv_amount: "1234.50",
  ledger_sale_amount: "1234.00",
  delta_amount: "0.50",
  delta_ratio: "0.0004",
  status: "ok",
  started_at: ago(n * day),
  completed_at: at(n * day - minute, "999"),
  ...extra,
});
export const runs = 32;
const runRows: readonly Row[] = [
  ...Array.from({ length: runs - 2 }, (_, n) => run(n)),
  run(98, { tape_gmv_amount: "0", ledger_sale_amount: "0", delta_amount: "0", delta_ratio: null }),
  run(99, {
    year_month: "2028-03",
    tape_gmv_amount: "999999999999.99",
    ledger_sale_amount: "-999999999999.99",
    delta_amount: "-0.01",
    delta_ratio: "-9999.9999",
    status: "drift-alarm",
    completed_at: ago(0),
  }),
];

/** The two policies, a third nobody reads here, and the documents of each by what is special about them. */
export const keys = {
  limits: "platform-operations.rate-limits",
  deadlines: "platform-operations.support-deadlines",
  remedies: "platform-operations.platform-remedies",
  other: "platform-operations.parity",
} as const;
export const documents = {
  limits: id("pol", 1),
  limitsBefore: id("pol", 2),
  limitsNext: id("pol", 3),
  limitsOff: id("pol", 4),
  deadlines: id("pol", 5),
  other: id("pol", 6),
} as const;
export const limitsValue = {
  incidentMultiplier: " 1.50 ",
  extra: theirWords,
  surfaces: {
    "parity.twice": { max: null, windowMs: 1_000 },
    // It has the name of the one before, and is read after it.
    " parity.twice ": { max: "0x10", windowMs: [60_000], disabled: false, more: true },
    "10": { max: 1_000_000, disabled: true },
    "9": {},
  },
};
const cases = [
  ["product-not-received", 48, 24],
  ["product-not-as-described", 48, 24],
  ["product-damaged", 48, 24],
  ["wrong-product-received", 48, 24],
  ["missing-products", 48, 24],
  ["authenticity-concern", 24, 12],
  ["return-request", 48, 24],
  ["buyer-cancel-request", 24, 24],
  ["seller-cannot-fulfill", null, 12],
  ["refund-status", null, 24],
  ["shipping-label-or-tracking", null, 24],
  ["payment-problem", null, 12],
] as const;
export const launchHours: Readonly<Record<string, Row>> = Object.fromEntries(
  cases.map(([name, sellerResponseHours, supportReviewHours]) => [name, { sellerResponseHours, supportReviewHours }]),
);
export const deadlinesValue = {
  ...launchHours,
  "product-not-received": { sellerResponseHours: "72", supportReviewHours: [336], postDeliveryOpenWindowDays: 30 },
  "refund-status": { supportReviewHours: 4, postDeliveryOpenWindowDays: null, more: theirWords },
  more: 1,
};

export const document = (documentId: string, policyKey: string, value: unknown, change: Row = {}): Row => ({
  document_id: documentId,
  policy_key: policyKey,
  context_name: "platform-operations",
  schema_summary: "{ more }",
  status: "active",
  value,
  effective_from: ago(10 * day),
  effective_until: null,
  created_at: ago(20 * day),
  updated_at: ago(5 * day),
  stream_version: 1,
  ...change,
});
const documentRows: readonly Row[] = [
  document(documents.limits, keys.limits, limitsValue, { effective_until: ago(-day) }),
  document(documents.limitsBefore, keys.limits, [], { effective_from: ago(11 * day) }),
  document(documents.limitsNext, keys.limits, {}, { effective_from: ago(-day) }),
  document(documents.limitsOff, keys.limits, [], { effective_from: ago(day), status: "inactive" }),
  document(documents.deadlines, keys.deadlines, deadlinesValue),
  document(documents.other, keys.other, { more: theirWords }),
];
/** A revision. Those the projection writes are numbered from `ownRevisions` on. */
const revision = (n: number | string, documentId: string, policyKey: string, change: Row = {}): Row => ({
  history_id: n,
  event_id: `evt_${n}`,
  document_id: documentId,
  policy_key: policyKey,
  event_type: "revised",
  actor_user_id: id("usr", 9),
  status: "active",
  value: evidence,
  effective_from: ago(10 * day),
  effective_until: null,
  recorded_at: ago(5 * day),
  ...change,
});
const ownRevisions = 201;
const revisionRows: readonly Row[] = [
  revision(81, documents.limits, keys.limits, { recorded_at: ago(8 * day), event_type: "created" }),
  // Two of one time are told by their numbers, not by the text of those.
  revision(90, documents.limits, keys.limits),
  revision(100, documents.limits, keys.limits, { effective_until: ago(day) }),
  revision("9007199254740993", documents.limits, keys.limits, { recorded_at: ago(hour), value: '"a text"' }),
  revision(111, documents.deadlines, keys.deadlines, { status: "inactive", value: deadlinesValue }),
  revision(112, documents.other, keys.other),
];

/**
 * More operators, because much money needs the yes of two: two of accounts of their own, one of the account the
 * platform's administrator acts for, the first of them in the account of the second, and that administrator in the
 * account of the first.
 */
export const colleagues = (
  [
    [16, id("acc", 6)],
    [17, id("acc", 7)],
    [18, accounts.platform],
    [16, id("acc", 7)],
    [9, id("acc", 6)],
  ] as const
).map(([n, account], index) => ({
  user: id("usr", n),
  account,
  membership: id("mbr", 16 + index),
  session: id("ses", 106 + index),
  secret: `session_${randomBytes(24).toString("base64url")}`,
}));
async function seedColleagues(auth: PgTransactionalPool) {
  const { sessions } = authModule.createServices(auth, {});
  const expiresAt = new Date(Date.now() + hour).toISOString();
  // The first two are of accounts nobody else has.
  for (const { account } of colleagues.slice(0, 2))
    await insert(auth, "auth_identity_accounts", {
      account_id: account,
      name: "colleague",
      display_name: "Colleague",
      account_type: "personal",
      status: "active",
    });
  for (const { user } of colleagues.slice(0, 3)) {
    const email = `${user}@example.test`.toLowerCase();
    await insert(auth, "auth_identity_users", {
      user_id: user,
      display_name: "Colleague",
      given_name: "Colleague",
      family_name: "Parity",
      primary_email: email,
      status: "active",
      contact_methods: [{ type: "email", value: email, verifiedAt: "2026-12-01T00:00:00.000Z" }],
      social_login_links: [],
    });
  }
  for (const { user, account, membership, session, secret } of colleagues) {
    await insert(auth, "auth_identity_user_memberships", {
      membership_id: membership,
      user_id: user,
      account_id: account,
      role_key: "platform-admin",
      role_permissions: [],
      status: "active",
    });
    await sessions.commandHandler({
      streamId: `auth.session-${session}`,
      command: {
        type: "StartSession",
        sessionId: session,
        userId: user,
        accountId: account,
        availableAccountIds: [account],
        authenticationMethod: "passkey",
        expiresAt,
      },
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: user, forAccountId: account },
      } as unknown as EventStoreContext,
    });
    await insert(auth, "identity_session_tokens", {
      session_id: session,
      token_hash: createHash("sha256").update(secret).digest("hex"),
      expires_at: expiresAt,
    });
  }
}

export async function seedPlatformOperations(urls: ContextUrls): Promise<Fixture> {
  const { pools, runtime, close } = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
    await seedColleagues(pools.auth!);
    await seedMembers(pools.identity!);
    const db = pools["platform-operations"]!;
    for (const [table, rows] of [
      ["platform_operations_reported_content_queue_pages", reportedRows],
      ["platform_operations_risk_alert_queue_pages", alertRows],
      ["experience_platform_feedback_pages", statementRows],
      ["experience_platform_feedback_prompt_pages", snoozedRows],
      ["platform_operations_commercial_terms_attention_pages", changeRows],
      ["platform_operations_gmv_reconciliation_runs", runRows],
      ["platform_policy_documents", documentRows],
      ["platform_policy_document_history", revisionRows],
      ["support_request_pages", caseRows],
      ["support_shipment_sources", shipmentRows],
      ["support_order_sources", orderRows],
      ["support_payment_dispute_sources", disputeRows],
      ["support_return_label_sources", returnRows],
    ] as const)
      for (const row of rows) await insert(db, table, row);
    await db.query(
      "SELECT setval(pg_get_serial_sequence('platform_policy_document_history', 'history_id'), $1, false)",
      [ownRevisions],
    );
    for (const [source, count] of Object.entries(noted) as [keyof typeof noted, number][])
      await noteEvents(pools[source]!, source, count);
    const { reportedContent } = runtime.services["platform-operations"] as PlatformOperationsServices;
    const context = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
    } as unknown as EventStoreContext;
    for (const targetId of Object.values(acted))
      await reportedContent.recordModerationAction(
        { targetType: "listing", targetId, action: "dismiss", note: theirWords, operatorUserId: id("usr", 9) },
        context,
      );
    return { callers, secrets: [...tokens, ...colleagues.map(({ secret }) => secret), theirWords, caseWords] };
  } finally {
    await close();
  }
}
