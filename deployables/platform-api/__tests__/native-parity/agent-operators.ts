import { createHash, randomBytes } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides } from "./databases";

export type Headers = Readonly<Record<string, string>>;
export type Asking = Readonly<Record<string, Headers>>;

/** Agents of the platform admin, by what each was granted. */
const granted = {
  "agent that reads": ["operations:read"],
  "agent that writes": ["operations:write"],
  "agent that reads and writes": ["operations:read", "operations:write", "catalog:read"],
  "agent without operations": ["catalog:read", "account:read"],
} as const;
export const minted: string[] = [];

export const before = "before a membership's stream";
export const during = "while it says so";

/**
 * Asks once for every state the membership of somebody who operates the platform can be in. `operates` says
 * whether they do then, and with them each agent that was granted it.
 */
export async function throughMemberships(
  { databases, fixture }: Bench,
  ask: (when: string, callers: Asking, operates: boolean) => Promise<void>,
) {
  const agents: Record<string, Headers> = {};
  for (const [index, [name, scopes]] of Object.entries(granted).entries()) {
    const secret = `ucp_at_${randomBytes(24).toString("base64url")}`;
    minted.push(secret);
    agents[name] = { authorization: `Bearer ${secret}` };
    for (const side of sides)
      await insert(databases.on(side, "identity"), "identity_linked_platform_authorizations", {
        authorization_id: id("upa", 950 + index),
        platform_profile_url: "https://agent.example.test/profile",
        client_id: "parity-operator",
        user_id: id("usr", 9),
        account_id: accounts.platform,
        scopes,
        status: "active",
        access_token_hash: createHash("sha256").update(secret).digest("hex"),
        access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        granted_at: "2026-12-01T00:00:00.000Z",
      });
  }
  const append = async (member: number, eventType: string, payload: object) => {
    for (const side of sides)
      await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
        streamId: `identity.membership-${id("mbr", member)}`,
        expectedVersion: "any",
        context: {
          tenantId: "tnt_identity",
          audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
        } as never,
        events: [{ eventType: `identity.membership.${eventType}`, payload: payload as never }],
      });
  };
  const grant = (member: number, more: object = {}) =>
    append(member, "granted", {
      membershipId: id("mbr", member),
      userId: id("usr", member),
      accountId: accounts.owner,
      roleKey: "platform-admin",
      ...more,
    });
  const of = (name: CallerName) => ({ [name]: fixture.callers[name].headers });
  const admin = of("platform admin");
  const nine = { ...admin, ...agents };

  await ask(before, nine, false);
  await grant(9, { accountId: accounts.platform });
  await ask(during, nine, true);
  for (const [event, payload, when, operates] of [
    ["role-changed", { roleKey: "owner" }, "once the role is another", false],
    ["role-changed", { roleKey: "platform-admin" }, "once it is the same again", true],
    ["revoked", {}, "once it is revoked", false],
    ["reinstated", {}, "once it is reinstated", true],
  ] as const) {
    await append(9, event, payload);
    await ask(when, nine, operates);
  }

  // The stream alone decides, not the role a session was given.
  await grant(1);
  await ask("whom only the stream says to operate", of("owner"), true);
  await grant(7, { userId: id("usr", 1) });
  await ask("whose membership is of another user", of("manager"), false);
  await grant(8, { accountId: accounts.platform });
  await ask("whose membership is of another account", of("fulfillment member"), false);
  await grant(2, { membershipId: "" });
  await ask("whose membership has no id", of("viewer"), false);
  await append(9, "archived", {});
  await ask("whose stream says what nobody knows", admin, false);
}
