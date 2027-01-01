import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { ago, day, hour } from "./times";

export type Text = "terms-of-service" | "payments-terms";
/** The version of both that is published, the only one that can count. */
export const published = "v3";

const policyOf = (text: Text) => `identity.${text}-active-version`;
const streamOf = (text: Text) => `platform-policy.consent-activation-authority-${policyOf(text)}`;
const activatedAt = "2026-12-01T00:00:00.000Z";
const activation = (version: string) => ({ version, documentId: "pol_1", activatedAt, actorUserId: "usr_1" });
/** What the authority of a text can say, in an order it can say it. */
export const said = {
  registered: { registration: { contextName: "identity", schemaSummary: "text", registeredAt: activatedAt } },
  activated: { activation: activation("v2") },
  replaced: { previousVersion: "v2", activation: activation(published) },
  deactivated: { deactivation: { deactivatedVersion: published, deactivatedAt: activatedAt, actorUserId: "usr_1" } },
} as const satisfies Readonly<Record<string, JsonObject>>;
export type Said = keyof typeof said;

/** What the authority of a text says next, on both sides, after as much as it has said. */
export async function say({ databases }: Bench, text: Text, kinds: readonly Said[], after = 0) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: streamOf(text),
      expectedVersion: after || "no_stream",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
      } as unknown as EventStoreContext,
      events: kinds.map((kind) => ({
        eventType: `platform-policy.consent-activation-authority.${kind}`,
        payload: { policyKey: policyOf(text), ...said[kind] },
      })),
    });
}

/** The authority of a text has said this and nothing else. */
export async function inForce(bench: Bench, text: Text, kinds: readonly Said[]) {
  for (const side of sides)
    for (const table of ["event_store_events", "event_store_streams"])
      await bench.databases.on(side, "identity").query(`DELETE FROM ${table} WHERE stream_id = $1`, [streamOf(text)]);
  if (kinds.length > 0) await say(bench, text, kinds);
}
/** The published version is in force. */
export const current = ["registered", "activated", "replaced"] as const;

export type Agreed = Readonly<{ version?: string; status?: "recorded" | "withdrawn"; user?: number; account?: string }>;
/**
 * Who agreed to a text, the last one last, and nobody else. A person agrees to the Terms of Service for themselves in
 * one account, and to the Payments Terms for the account. The owner who asks is the user 1.
 */
export async function agreedTo({ databases }: Bench, text: Text, all: readonly Agreed[]) {
  const isOfAccount = text === "payments-terms";
  for (const side of sides) {
    const db = databases.on(side, "identity");
    for (const table of ["identity_consents", "identity_consent_current_states"])
      await db.query(`DELETE FROM ${table} WHERE policy_key = $1`, [text]);
    for (const [n, { version = published, status = "recorded", user = 1, account = accounts.owner }] of all.entries()) {
      const at = new Date(Date.parse(ago(day)) + n * hour).toISOString();
      const row = {
        subject_type: isOfAccount ? "account" : "user",
        user_id: id("usr", user),
        account_id: account,
        policy_key: text,
        consent_id: id("cns", 700 + n),
        policy_version: version,
        status,
        recorded_at: at,
        withdrawn_at: status === "withdrawn" ? at : null,
        updated_at: at,
      };
      await insert(db, "identity_consents", row);
      // It keeps the last one alone of each person, or of each account.
      const subject = isOfAccount ? account : row.user_id;
      await db.query("DELETE FROM identity_consent_current_states WHERE subject_id = $1 AND policy_key = $2", [
        subject,
        text,
      ]);
      const last = { ...row, subject_id: subject, last_event_global_position: n + 1 };
      await insert(db, "identity_consent_current_states", last);
    }
  }
}

const anyText = [
  ["nobody agreed to", []],
  ["they agreed to in an older version", [{ version: "v2" }]],
  ["they agreed to and took back", [{ status: "withdrawn" }]],
  ["they agreed to before they took it back", [{}, { status: "withdrawn" }]],
] as const satisfies readonly (readonly [string, readonly Agreed[]])[];
/** What does not count as agreeing to each text, for the owner who asks. */
export const notAgreed: Readonly<Record<Text, readonly (readonly [string, readonly Agreed[]])[]>> = {
  "terms-of-service": [
    ...anyText,
    ["another agreed to in the account", [{ user: 7 }]],
    ["they agreed to in another account", [{ account: accounts.stranger }]],
  ],
  "payments-terms": [
    ...anyText,
    ["another took back last", [{}, { user: 7, status: "withdrawn" }]],
    ["they agreed to for another account", [{ account: accounts.stranger }]],
  ],
};
/** What counts, though it is not the plain case. */
export const agreedAll: Readonly<Record<Text, readonly (readonly [string, readonly Agreed[]])[]>> = {
  "terms-of-service": [
    ["they agreed to again", [{ status: "withdrawn" }, {}]],
    ["another took back later", [{}, { user: 7, status: "withdrawn" }]],
    ["they took back in another account", [{}, { account: accounts.stranger, status: "withdrawn" }]],
  ],
  "payments-terms": [["another agreed to last", [{ status: "withdrawn" }, { user: 7 }]]],
};
