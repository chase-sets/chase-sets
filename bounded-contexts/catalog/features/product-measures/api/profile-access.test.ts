import { resolveRolePermissions, type ResolvedActor } from "@chase-sets/auth-context";
import { createMcpRoutes } from "@chase-sets/platform-runtime/mcp";
import { createId } from "@chase-sets/primitives/typed-ids";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { normalizeProfile } from "../domain/profile";
import { createProductMeasureProfileMcpHandlers } from "./mcp";
import type { ProductMeasureProfileResult, ProductMeasureProfileServices } from "./profiles";
import { productMeasureProfileRoutes } from "./route";

const profileId = createId("pmp");
const otherId = createId("pmp");
const profile = {
  profileId,
  key: "shirt",
  name: "Shirt",
  matchBlueprintId: createId("bpr"),
  matchCategoryIds: [createId("ctg")],
  matchSelectedOptions: [{ dimensionId: createId("dim"), optionId: createId("chc") }],
  matchFieldValues: [{ fieldId: createId("fld"), value: "cotton" }],
  precedence: 50,
  unitLengthInches: 12,
  unitWidthInches: 10,
  unitHeightInches: 1,
  unitWeightOunces: 6,
  physicalFlags: ["bendable" as const],
  stackBehavior: "stackable-height" as const,
  confidence: "measured" as const,
};
const result: ProductMeasureProfileResult = {
  version: 1,
  state: { status: "active", profile: normalizeProfile(profile), measureRevision: 1 },
  impact: { matchedItems: 3, itemsGainingMeasure: 3, itemsLosingMeasure: 0, alsoMatchedBy: [], moves: [] },
};
const createCommand = {
  profileId,
  command: { type: "CreateProductMeasureProfile", profile },
  acceptedProfileIds: undefined,
};
const reviseCommand = {
  profileId,
  command: { type: "ReviseProductMeasureProfile", changes: { precedence: 5 } },
  acceptedProfileIds: [otherId],
};
const archiveCommand = {
  profileId,
  command: { type: "ArchiveProductMeasureProfile" },
  acceptedProfileIds: undefined,
};

function createServices() {
  return {
    listProfiles: vi.fn<ProductMeasureProfileServices["listProfiles"]>().mockResolvedValue([]),
    previewProfile: vi.fn<ProductMeasureProfileServices["previewProfile"]>().mockResolvedValue(result),
    changeProfile: vi.fn<ProductMeasureProfileServices["changeProfile"]>().mockResolvedValue(result),
    seedProfiles: vi.fn<ProductMeasureProfileServices["seedProfiles"]>(),
  };
}

const operator: ResolvedActor = {
  roleKey: "platform-admin",
  permissions: resolveRolePermissions("platform-admin"),
  accountId: "account_operator",
  userId: "user_operator",
  sessionId: "session",
  tenantId: "tenant",
  membershipId: "membership",
  agentGrant: {
    grantId: "grant",
    platformProfileUrl: "https://example.test/platform",
    scopes: ["operations:write"],
    rolePermissions: resolveRolePermissions("platform-admin"),
  },
};

function createTools(services: ProductMeasureProfileServices) {
  const app = new Hono<{ Variables: { actor: ResolvedActor } }>();
  app.use("*", async (c, next) => {
    c.set("actor", operator);
    await next();
  });
  app.route(
    "/mcp",
    createMcpRoutes({
      toolHandlers: createProductMeasureProfileMcpHandlers(services).toolHandlers,
      operatorAuthority: async () => ({
        kind: "granted",
        membershipId: operator.membershipId,
        roleKey: "platform-admin",
        rolePermissions: operator.permissions,
      }),
      allowInMemoryIdempotencyStoreForTests: true,
    }),
  );
  return async (name: string, args: Record<string, unknown> = {}) => {
    const response = await app.request("/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "request",
        method: "tools/call",
        params: { name: `catalog.${name}`, arguments: args },
      }),
    });
    const body = (await response.json()) as {
      error?: unknown;
      result: { isError?: boolean; structuredContent?: unknown };
    };
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    return body.result;
  };
}

it("lets an agent list, preview, create, revise and archive profiles", async () => {
  const services = createServices();
  const call = createTools(services);

  expect((await call("list-product-measure-profiles")).structuredContent).toEqual({ items: [], total: 0, count: 0 });

  const preview = await call("preview-product-measure-profile", { action: "create", ...profile });
  expect(preview.isError, JSON.stringify(preview)).not.toBe(true);
  expect(preview.structuredContent).toMatchObject({ impact: { itemsGainingMeasure: 3 } });
  expect(services.previewProfile).toHaveBeenCalledWith(createCommand);
  expect(services.changeProfile).not.toHaveBeenCalled();

  const confirm = (key: string) => ({ confirmed: true, idempotencyKey: key });
  for (const [name, args, command] of [
    ["create", profile, createCommand],
    ["revise", { profileId, precedence: 5, acceptedProfileIds: [otherId] }, reviseCommand],
    ["archive", { profileId }, archiveCommand],
  ] as const) {
    const tool = `${name}-product-measure-profile`;
    const confirmationText = `${name[0]!.toUpperCase()}${name.slice(1)} Product Measure Profile.`;
    const input = { ...args, confirmationText };
    expect((await call(tool, { ...input, ...confirm(`${name}-no`), confirmed: false })).isError, name).toBe(true);
    services.changeProfile.mockClear();
    const first = await call(tool, { ...input, ...confirm(name) });
    expect(first.isError, JSON.stringify(first)).not.toBe(true);
    expect(await call(tool, { ...input, ...confirm(name) })).toEqual(first);
    expect(services.changeProfile).toHaveBeenCalledOnce();
    expect(services.changeProfile).toHaveBeenCalledWith(
      command,
      expect.objectContaining({
        audit: { performedByUserId: operator.userId, forAccountId: operator.accountId },
      }),
    );
  }
});

it("refuses an actor that is no operator, an estimated size and an unknown property", async () => {
  const services = createServices();
  const { toolHandlers } = createProductMeasureProfileMcpHandlers(services);
  const seller = { ...operator, roleKey: "account-owner" as never };
  for (const [name, handler] of Object.entries(toolHandlers)) {
    await expect(
      handler({ actor: seller, arguments: { ...profile, action: "create", confirmed: true } } as never),
      name,
    ).rejects.toThrow("Missing required operator permission");
  }
  const create = toolHandlers["catalog.create-product-measure-profile"]!;
  for (const [change, message] of [
    [{ confidence: "conservative-estimate" }, "confidence"],
    [{ profileId: "shirt" }, "profileId"],
    [{ weight: 6 }, "weight"],
  ] as const) {
    await expect(
      create({ actor: operator, arguments: { ...profile, ...change, confirmed: true } } as never),
      message,
    ).rejects.toThrow(message);
  }
  expect(services.changeProfile).not.toHaveBeenCalled();
});

it("offers the same changes over HTTP", async () => {
  const services = createServices();
  const context = { tenantId: "tenant" } as never;
  const app = new Hono<CatalogAuthoringEnv>();
  app.use("*", async (c, next) => {
    c.set("context", context);
    await next();
  });
  app.route("/profiles", productMeasureProfileRoutes(services));
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`/profiles${path}`, {
      method,
      body: body && JSON.stringify(body),
    } as RequestInit);
    return { status: response.status, body: (await response.json()) as unknown };
  };

  expect(await send("GET", "")).toEqual({ status: 200, body: { items: [], total: 0, count: 0 } });
  expect(await send("POST", "/preview", { action: "create", ...profile })).toMatchObject({
    status: 200,
    body: { impact: { matchedItems: 3 } },
  });
  expect(services.previewProfile).toHaveBeenCalledWith(createCommand);
  expect(services.changeProfile).not.toHaveBeenCalled();

  expect((await send("POST", "", profile)).status).toBe(201);
  expect(services.changeProfile).toHaveBeenLastCalledWith(createCommand, context);
  // The path names the profile, whatever the body says.
  await send("PUT", `/${profileId}`, { profileId: otherId, precedence: 5, acceptedProfileIds: [otherId] });
  expect(services.changeProfile).toHaveBeenLastCalledWith(reviseCommand, context);
  await send("POST", `/${profileId}/archive`);
  expect(services.changeProfile).toHaveBeenLastCalledWith(archiveCommand, context);
});
