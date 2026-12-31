import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import { TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import type { IdentityApiEnv } from "../../../api";
import type { AccountManagementServices } from "../../account-management/api/runtime";
import { decideUser, evolveUser, initialUserState } from "../domain/domain";
import { UserProfileFieldError } from "../domain/errors";
import type { UserServices } from "./runtime";
import { userRoutes } from "./route";

const userId = "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const actor: ResolvedActor = {
  sessionId: "ses_1",
  tenantId: "tnt_identity",
  userId,
  accountId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  membershipId: "mbr_1",
  roleKey: "owner",
  permissions: ["security.manage"],
};

function buildApp(
  services: Partial<UserServices>,
  accountManagement?: AccountManagementServices,
  resolvedActor = actor,
) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", resolvedActor);
    c.set("context", {
      tenantId: "tnt_identity" as never,
      audit: { performedByUserId: actor.userId as never, forAccountId: actor.accountId as never },
      trace: {},
    } as EventStoreContext);
    await next();
  });
  app.route("/users", userRoutes(services as UserServices, accountManagement));
  return app;
}

it.each([
  ["owner", 403],
  ["platform-admin", 201],
] as const)("authorizes user creation for %s with the settled grants", async (roleKey, status) => {
  const commandHandler = vi.fn(async () => ({ version: 1, state: { status: "active" } }));
  const app = buildApp({ commandHandler: commandHandler as never }, undefined, {
    ...actor,
    roleKey,
    permissions: ROLE_PERMISSIONS[roleKey],
  });
  const response = await app.request("/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId: "usr_synthetic_new", displayName: "Synthetic user" }),
  });
  expect(response.status).toBe(status);
  expect(commandHandler).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
});

it.each([
  ["last-method", 409, "last_sign_in_method"],
  [{ version: 3, state: { status: "active" } }, 200, undefined],
])("answers a switched off sign-in method (%j) with %i", async (outcome, status, code) => {
  const switchOffAuthMethod = vi.fn(async () => outcome);
  const response = await buildApp({ switchOffAuthMethod: switchOffAuthMethod as never }).request(
    `/users/${userId}/auth-methods/password`,
    { method: "DELETE" },
  );
  expect(response.status).toBe(status);
  expect(((await response.json()) as { error?: { code: string } }).error?.code).toBe(code);
  expect(switchOffAuthMethod).toHaveBeenCalledWith(expect.objectContaining({ userId, authMethod: "password" }));
});

describe("adding a contact method", () => {
  const admin: ResolvedActor = {
    ...actor,
    roleKey: "platform-admin",
    permissions: ROLE_PERMISSIONS["platform-admin"],
  };
  const otherId = "usr_01ARZ3NDEKTSV4RRFFQ69G5FAW";
  const add = (contactMethodType: string, value: string) => ({
    path: `/users/${userId}/contact-methods`,
    body: { contactMethodId: "ctm_01ARZ3NDEKTSV4RRFFQ69G5FAV", contactMethodType, value },
  });
  const create = {
    path: "/users",
    body: { userId: "usr_synthetic_new", displayName: "Synthetic user", primaryEmail: "held@example.test" },
  };

  async function send(holderId: string | null, { path, body }: { path: string; body: object }) {
    const commandHandler = vi.fn(async () => ({ version: 2, state: { status: "active" } }));
    const holder = vi.fn(async () => (holderId ? { user_id: holderId, display_name: "Somebody Else" } : null));
    const app = buildApp(
      { commandHandler: commandHandler as never, getUserByEmail: holder as never, getUserByPhone: holder as never },
      undefined,
      admin,
    );
    const response = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { response, commandHandler, holder };
  }

  it.each([
    ["an email", add("email", "held@example.test"), "held@example.test"],
    ["a phone number", add("phone", "+15555550100"), "+15555550100"],
    ["a new user's email", create, "held@example.test"],
  ] as const)("answers a conflict for %s another user has, without naming them", async (_what, request, value) => {
    const { response, commandHandler, holder } = await send(otherId, request);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "contact_method_in_use", message: "Another user already has this contact method." },
    });
    expect(holder).toHaveBeenCalledExactlyOnceWith(value);
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it.each([null, userId])("adds one that nobody else has (holder %s)", async (holderId) => {
    const { response, commandHandler } = await send(holderId, add("email", "free@example.test"));
    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledOnce();
  });
});

describe("confirming a contact method", () => {
  const admin: ResolvedActor = {
    ...actor,
    roleKey: "platform-admin",
    permissions: ROLE_PERMISSIONS["platform-admin"],
  };
  const made = decideUser(initialUserState, {
    type: "CreateUser",
    userId,
    displayName: "Synthetic user",
    primaryEmail: "synthetic@example.test",
  }).reduce(evolveUser, initialUserState);
  const primaryEmail = made.contactMethods[0]!.contactMethodId;

  async function confirm(contactMethodId: string, resolvedActor = admin) {
    const commandHandler = vi.fn(async () => ({ version: 2, state: { status: "active" } }));
    const app = buildApp({ commandHandler: commandHandler as never }, undefined, resolvedActor);
    // The host answers for an id of another kind.
    app.onError((error, c) => {
      if (!(error instanceof TypedIdBoundaryDomainError)) throw error;
      return c.json(error.body, error.status);
    });
    const path = `/users/${userId}/contact-methods/${encodeURIComponent(contactMethodId)}/verify`;
    return { response: await app.request(path, { method: "POST" }), commandHandler };
  }

  it.each([primaryEmail, "ctm_1"])("confirms %s", async (contactMethodId) => {
    const { response, commandHandler } = await confirm(contactMethodId);
    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        streamId: `identity.user-${userId}`,
        command: { type: "VerifyContactMethod", contactMethodId, verifiedAt: expect.any(String) },
        context: expect.objectContaining({
          audit: { performedByUserId: admin.userId, forAccountId: admin.accountId },
        }),
      }),
    );
  });

  it.each(["usr_other-primary-email", `${userId}-primary-phone`, `${primaryEmail}-2`, userId, "contact"])(
    "refuses %s, which names no contact method of the user",
    async (contactMethodId) => {
      const { response, commandHandler } = await confirm(contactMethodId);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
        "contactMethodId must start with ctm_.",
      );
      expect(commandHandler).not.toHaveBeenCalled();
    },
  );

  it("is for a platform admin alone, also for one's own email", async () => {
    const { response, commandHandler } = await confirm(primaryEmail, actor);
    expect(response.status).toBe(403);
    expect(commandHandler).not.toHaveBeenCalled();
  });
});

describe("user API profile update", () => {
  it("refuses a direct update's blank display name with the field that is blank", async () => {
    const commandHandler = vi.fn(async () => {
      throw new UserProfileFieldError("displayName");
    });
    const response = await buildApp({ commandHandler: commandHandler as never }).request(`/users/${userId}`, {
      method: "PUT",
      body: JSON.stringify({ displayName: "  ", givenName: "North" }),
      headers: { "Content-Type": "application/json" },
    });
    const message = "Display name is required.";
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "validation_failed", message, details: [{ field: "displayName", code: "required", message }] },
    });
  });

  it("answers a keyed update's blank display name as the field that is blank", async () => {
    const accountManagement = {
      submit: vi.fn(async () => ({
        outcome: "not-recorded",
        code: "validation-failed",
        userProfileField: "displayName",
      })),
      lookup: vi.fn(),
    } as unknown as AccountManagementServices;
    const response = await buildApp({}, accountManagement).request(`/users/${userId}`, {
      method: "PUT",
      body: JSON.stringify({ displayName: " ", givenName: "", familyName: "" }),
      headers: { "Content-Type": "application/json", "Idempotency-Key": "c626f8c0-f697-4e78-82cf-ef162634f998" },
    });
    const message = "Display name is required.";
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: { code: "validation_failed", message, details: [{ field: "displayName", code: "required", message }] },
    });
  });
});
