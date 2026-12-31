import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";

const projection = "identity-membership-projection";
const checkpoint = "identity-membership-projection:identity:v1";

const join = (identity: PgQueryable, n: number, account: string, status = "active") =>
  insert(identity, "identity_user_memberships", {
    membership_id: `mbr_${n}_${account}`,
    user_id: id("usr", n),
    account_id: account,
    role_key: "platform-admin",
    status,
  });

/** What Identity knows of the platform's operator, once it has read every membership. */
export async function seedMembers(identity: PgQueryable) {
  await identity.query(
    `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
      VALUES ('identity', $1, 'active', now()) ON CONFLICT DO NOTHING`,
    [projection],
  );
  await join(identity, 9, accounts.platform);
}

async function everywhere({ databases }: Bench, sql: string, values: readonly unknown[] = []) {
  for (const side of sides) await databases.on(side, "identity").query(sql, [...values]);
}

/** A person belongs to an account from now on, whichever one they are signed in to. */
export async function joins({ databases }: Bench, n: number, account: string, status?: string) {
  for (const side of sides) await join(databases.on(side, "identity"), n, account, status);
}
export const parts = (bench: Bench, n: number, account: string) =>
  everywhere(bench, "DELETE FROM identity_user_memberships WHERE user_id = $1 AND account_id = $2", [
    id("usr", n),
    account,
  ]);

/** Looks at it each time nobody can say which accounts a person belongs to, and once more when it is known again. */
export async function whileUnknown(bench: Bench, n: number, look: (why: string, isKnown: boolean) => Promise<void>) {
  const user = id("usr", n);
  const stream = `identity.membership-parity-${n}`;
  const states: readonly (readonly [why: string, begin: string, end: string, values?: readonly unknown[]])[] = [
    [
      "before all memberships were read",
      "UPDATE event_projection_group_generations SET projection_name = 'parity' WHERE projection_name = $1",
      "UPDATE event_projection_group_generations SET projection_name = $1 WHERE projection_name = 'parity'",
      [projection],
    ],
    [
      "while they are read again",
      "UPDATE event_projection_group_generations SET state = 'rebuilding' WHERE projection_name = $1",
      "UPDATE event_projection_group_generations SET state = 'active' WHERE projection_name = $1",
      [projection],
    ],
    [
      "after a crash emptied them",
      `INSERT INTO event_subscription_checkpoints
          (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at)
        VALUES ($1, '${projection}', 'identity', 1, 5, now())`,
      "DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
      [checkpoint],
    ],
    [
      "while one of theirs is stopped",
      `WITH stream AS (
          INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 1, now())
        ), stopped AS (
          INSERT INTO event_projection_blocked_streams (projection_key, stream_id, first_blocked_global_position,
              first_blocked_stream_version, last_seen_global_position, state, updated_at)
            VALUES ('${checkpoint}', $1, 1, 1, 1, 'retrying', now())
        )
        INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name,
            stream_category, event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id)
          VALUES ('evt_' || $1, $1, 1, 'tnt_identity', 'identity', 'membership', 'identity.membership.granted',
            jsonb_build_object('userId', '${user}'), now(), now(), 'usr_1', 'acc_1')`,
      `WITH stopped AS (DELETE FROM event_projection_blocked_streams WHERE stream_id = $1)
        DELETE FROM event_store_streams WHERE stream_id = $1`,
      [stream],
    ],
    [
      "when they belong to none",
      "UPDATE identity_user_memberships SET user_id = 'parity' WHERE user_id = $1",
      "UPDATE identity_user_memberships SET user_id = $1 WHERE user_id = 'parity'",
      [user],
    ],
    [
      "when Identity does not answer",
      "ALTER TABLE identity_user_memberships RENAME TO parity_memberships",
      "ALTER TABLE parity_memberships RENAME TO identity_user_memberships",
    ],
  ];
  for (const [why, begin, end, values = []] of states) {
    await everywhere(bench, begin, values);
    await look(why, false);
    await everywhere(bench, end, values);
  }
  await look("when it is known", true);
}
