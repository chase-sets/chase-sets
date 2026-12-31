import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import { sides, type Side } from "./databases";

/** What Identity does by itself, as when the last passkey is gone. */
export const system = "usr_identity_system";

export type Step = readonly [type: string, payload: JsonObject, by?: string];
export const on = (authMethod: string, by?: string): Step => ["auth-method-enabled", { authMethod }, by];
export const off = (authMethod: string, by?: string): Step => ["auth-method-disabled", { authMethod }, by];

export const stream = (person: string) => `identity.user-${person}`;
export const context = (by: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: by, forAccountId: accounts.platform },
  }) as unknown as EventStoreContext;

/**
 * Stores what happened to somebody, who may be another on each side, each step by whoever did it, and says how many
 * events there are then.
 */
export async function happened({ databases }: Bench, who: string | ((side: Side) => string), steps: readonly Step[]) {
  let version = 0;
  for (const side of sides) {
    const person = typeof who === "string" ? who : who(side);
    const pool = databases.on(side, "identity");
    const count = await pool.query("SELECT event_id FROM event_store_events WHERE stream_id = $1", [stream(person)]);
    version = count.rows.length;
    for (const [type, payload, by = person] of steps) {
      await createPostgresEventStore({ pool }).appendToStream({
        streamId: stream(person),
        expectedVersion: version === 0 ? "no_stream" : version,
        context: context(by),
        events: [{ eventType: `identity.user.${type}`, payload }],
      });
      version += 1;
    }
  }
  return version;
}
