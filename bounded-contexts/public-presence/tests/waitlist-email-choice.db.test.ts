// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { module as publicPresenceModule } from "../index";
import { createPublicPresenceServices } from "../support/runtime-support/services";
import { waitlistEmailPolicy } from "../features/waitlist/domain/email-policy";
import { waitlistUnsubscribeLink } from "../features/waitlist/integrations/transactional-email/transactional-email-intents";
import { buildWaitlistTransactionalEmailProjectionHandlers } from "../features/waitlist/integrations/transactional-email/transactional-email-projector";
import { WAITLIST_EMAILS_STOPPED_LAST_ERROR } from "../features/waitlist/read-model/email-choices";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const context: EventStoreContext = {
  tenantId: "tnt_test" as TenantId,
  audit: { performedByUserId: "usr_operator" as UserId, forAccountId: "acc_test" as AccountId },
};
const ADDRESS = "1 Example Street, Testville";

describeDb("stopping waitlist emails", () => {
  let pools: Readonly<Record<"public-presence", PgTransactionalPool>>;
  const pool = () => pools["public-presence"];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["public-presence"],
      "public_presence_waitlist_email_choice",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(publicPresenceModule, pool());
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  const setAddress = (postalAddress: string) =>
    pool().query(
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, value, status, effective_from, effective_until, created_at, updated_at)
       VALUES ('pol_waitlist_emails', $1, 'public-presence', '{ postalAddress }', $2::jsonb, 'active', now() - interval '1 hour', NULL, now(), now())`,
      [waitlistEmailPolicy.policyKey, JSON.stringify({ postalAddress })],
    );

  /** Applies a fact as the projection does. */
  async function apply(type: string, signupId: string, email: string) {
    const services = createPublicPresenceServices(pool());
    const handlers = buildWaitlistTransactionalEmailProjectionHandlers(services.db, services.notificationOutbox);
    const at = new Date().toISOString();
    await handlers[type]!({
      id: `evt_${type}_${signupId}`,
      type,
      streamId: `public-presence.waitlist-signup-${signupId}`,
      globalPosition: "1",
      trace: {},
      timing: { occurredAt: at, recordedAt: at },
      data: { signupId, email, recordedAt: at, waveNumber: 1 },
    } as never);
  }
  const join = (signupId: string, email: string) => apply("public-presence.waitlist-signup.recorded", signupId, email);
  const admit = (signupId: string, email: string) => apply("public-presence.waitlist-signup.admitted", signupId, email);

  const statuses = async (signupId: string) =>
    (
      await pool().query<{ status: string; last_error: string | null }>(
        "SELECT status, last_error FROM notification_outbox WHERE delivery_id LIKE '%:' || $1 || '%' ORDER BY outbox_id",
        [signupId],
      )
    ).rows;
  const keyOf = async (email: string) =>
    (
      await pool().query<{ link_key: string }>(
        "SELECT link_key FROM public_presence_waitlist_email_choices WHERE email = $1",
        [email],
      )
    ).rows[0]!.link_key;
  const set = (linkKey: string, wanted: boolean) =>
    createPublicPresenceServices(pool()).waitlist.setWaitlistEmails({ linkKey, wanted }, context);

  it("queues nothing without a postal address", async () => {
    await join("wls_a", "a@example.com");
    await setAddress("  ");
    await join("wls_a", "a@example.com");
    expect(await statuses("wls_a")).toEqual([]);
    expect((await pool().query("SELECT 1 FROM public_presence_waitlist_email_choices")).rows).toEqual([]);
  });

  it("ends what waits, keeps later emails from being queued and leaves everyone else's alone", async () => {
    await setAddress(ADDRESS);
    await join("wls_a", "a@example.com");
    await join("wls_b", "b@example.com");
    const key = await keyOf("a@example.com");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    await pool().query("UPDATE notification_outbox SET status = 'sent' WHERE delivery_id LIKE '%wls_a:welcome'");
    // One is being sent, and one of its address is no waitlist news.
    await pool().query(
      `UPDATE notification_outbox SET status = 'sending', claim_owner_id = 'w', claimed_until = now() + interval '1 minute'
       WHERE delivery_id LIKE '%wls_a:fee-lock'`,
    );
    await pool().query(
      `UPDATE notification_outbox SET channel_json = '{"channel":"email","to":[{"email":"a@example.com"}]}'
       WHERE delivery_id LIKE '%wls_b:welcome'`,
    );

    await set(key, false);
    await set(key, false);

    const ended = { status: "failed", last_error: WAITLIST_EMAILS_STOPPED_LAST_ERROR };
    expect(await statuses("wls_a")).toEqual([{ status: "sent", last_error: null }, ended, ended, ended]);
    expect((await statuses("wls_b")).map(({ status }) => status)).toEqual(Array(4).fill("pending"));

    // A replay, a second signup under another id and an invitation.
    await join("wls_a", "a@example.com");
    await join("wls_a2", " A@Example.com ");
    await admit("wls_a", "a@example.com");
    expect(await statuses("wls_a2")).toEqual([]);
    expect(await statuses("wls_a")).toEqual([{ status: "sent", last_error: null }, ended, ended, ended]);
  });

  it("sends later emails again once the same link resumes them, and none of the ended ones", async () => {
    await setAddress(ADDRESS);
    await join("wls_a", "a@example.com");
    const key = await keyOf("a@example.com");
    await set(key, false);
    await set(key, true);
    await join("wls_a", "a@example.com");
    expect((await statuses("wls_a")).map(({ status }) => status)).toEqual(Array(4).fill("failed"));

    await admit("wls_a", "a@example.com");
    const last = await pool().query<{ status: string; channel_json: string }>(
      "SELECT status, channel_json FROM notification_outbox WHERE delivery_id LIKE '%beta-invitation:wls_a'",
    );
    expect(last.rows[0]!.status).toBe("pending");
    expect(JSON.parse(last.rows[0]!.channel_json).templateData).toMatchObject({
      unsubscribeLink: waitlistUnsubscribeLink(key),
      postalAddress: ADDRESS,
    });
  });

  it("does not miss an email queued while the address stops them", async () => {
    await setAddress(ADDRESS);
    await join("wls_a", "a@example.com");
    const key = await keyOf("a@example.com");
    const client = await pool().connect();
    let stopping: Promise<void>;
    try {
      await client.query("BEGIN");
      const services = createPublicPresenceServices(pool());
      const { createPostgresNotificationOutbox } = await import("@chase-sets/notification-outbox");
      const handlers = buildWaitlistTransactionalEmailProjectionHandlers(
        client,
        createPostgresNotificationOutbox({ db: client }),
      );
      const at = new Date().toISOString();
      await handlers["public-presence.waitlist-signup.admitted"]!({
        id: "evt_admitted",
        type: "public-presence.waitlist-signup.admitted",
        streamId: "public-presence.waitlist-signup-wls_a",
        globalPosition: "2",
        trace: {},
        timing: { occurredAt: at, recordedAt: at },
        data: { signupId: "wls_a", email: "a@example.com", waveNumber: 1 },
      } as never);
      stopping = services.waitlist.setWaitlistEmails({ linkKey: key, wanted: false }, context);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await stopping;
    expect((await statuses("wls_a")).map(({ status }) => status)).toEqual(Array(5).fill("failed"));
  });
});
