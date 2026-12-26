import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { OperatorAuthorityDenialReason, ResolvedActor } from "@chase-sets/auth-context";
import { createAgentGrantRateLimiter } from "./agent-guardrails";
import { createMcpRoutes, type CreateMcpRoutesOptions, type McpAuditRecord } from "./mcp";
import { AGENT_ACTIVITY_REASONS, agentActivityReason } from "./mcp-activity-reasons";
import type { McpServiceDescriptor, McpToolDescriptor } from "./mcp-contracts";
import { MCP_PRINCIPAL_BUSY_REASON, MCP_TOOL_CALLS_BUSY_REASON } from "./mcp-tool-call-limiter";

const text = (description: string) => ({ type: "string" as const, description });

function tool(name: string, overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    name: `inventory.${name}`,
    title: "Synthetic Tool",
    description: "Synthetic tool.",
    availability: "available",
    serviceId: "inventory",
    risk: "read",
    inputSchema: { type: "object", additionalProperties: false, properties: { accountId: text("Account.") } },
    permissionBoundary: {
      scope: "account",
      requiredPermissions: ["inventory.view"],
      accountScoped: true,
      auditPrincipal: "actor",
    },
    guardrails: {
      confirmation: { required: false },
      idempotencyKey: "not-applicable",
      idempotencyAuthority: "platform",
      dryRunSupported: false,
      notes: [],
    },
    audit: { eventName: `mcp.inventory.${name}`, targetType: "item", sensitiveInputFields: [] },
    expectedUsage: ["Synthetic."],
    ...overrides,
  };
}

const read = tool("read");
const operator = tool("operator", {
  permissionBoundary: {
    scope: "operator",
    requiredPermissions: ["catalog.manage"],
    accountScoped: false,
    auditPrincipal: "actor",
  },
});
const payout = tool("payout", {
  permissionBoundary: { ...read.permissionBoundary, requiredPermissions: ["payouts.request"] },
});
const write = tool("write", {
  risk: "sensitive",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { idempotencyKey: text("Key."), value: text("Value.") },
  },
  guardrails: { ...read.guardrails, idempotencyKey: "required" },
});
const owner = tool("owner", {
  ...write,
  name: "inventory.owner",
  guardrails: { ...write.guardrails, idempotencyAuthority: "owner" },
});
const titleBound = tool("title-bound", {
  risk: "sensitive",
  inputSchema: { type: "object", additionalProperties: false, properties: { confirmationText: text("Title.") } },
  guardrails: { ...read.guardrails, confirmation: { required: true, matchInputField: "confirmationText" } },
});
const inputBound = tool("input-bound", {
  risk: "sensitive",
  inputSchema: { type: "object", additionalProperties: false, properties: { plan: text("Plan.") } },
  guardrails: { ...read.guardrails, confirmation: { required: true, matchInputValue: "plan" } },
});

const itemUri = "chase-sets://inventory/{accountId}/summary";
const services: readonly McpServiceDescriptor[] = [
  {
    serviceId: "inventory",
    serviceName: "Inventory",
    kind: "bounded-context",
    owner: "bounded-contexts/inventory",
    serviceBoundary: "Synthetic capabilities.",
    tools: [read, operator, payout, write, owner, titleBound, inputBound],
    resources: [
      {
        uriTemplate: itemUri,
        title: "Summary",
        description: "Synthetic resource.",
        availability: "available",
        serviceId: "inventory",
        permissionBoundary: read.permissionBoundary,
        expectedUsage: ["Synthetic."],
      },
    ],
  },
];

const agent: ResolvedActor = {
  sessionId: "ucp:lpa_1",
  tenantId: "tenant_1",
  userId: "user_1",
  accountId: "account_1",
  membershipId: "member_1",
  roleKey: "manager",
  permissions: ["inventory.view"],
  agentGrant: {
    grantId: "lpa_1",
    platformProfileUrl: "https://agent.example/.well-known/ucp",
    scopes: ["inventory:read", "operations:write"],
    rolePermissions: ["inventory.view", "payouts.request"],
  },
};

type Call = Readonly<{ method?: string; name?: string } & Record<string, unknown>>;

/** What the MCP routes audit for the last of `calls`, as the activity read words it. */
async function auditedReason(calls: Call | readonly Call[], options: CreateMcpRoutesOptions = {}, actor = agent) {
  const audit = vi.fn<(record: McpAuditRecord) => void>();
  const app = new Hono<{ Variables: { actor: ResolvedActor } }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  const handled = [read, operator, payout, write, owner, titleBound, inputBound];
  app.route(
    "/",
    createMcpRoutes({
      services,
      toolHandlers: Object.fromEntries(handled.map(({ name }) => [name, () => ({ ok: true })])),
      resourceHandlers: { [itemUri]: () => ({ ok: true }) },
      audit,
      ...options,
    }),
  );
  for (const { method = "tools/call", ...params } of [calls].flat() as Call[]) {
    await app.request("/", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "1", method, params }) });
  }
  const record = audit.mock.lastCall?.[0];
  if (!record) throw new Error("The call was not audited.");
  return { outcome: record.outcome, code: agentActivityReason(record.outcome, record.reason ?? null) };
}

const denied = (code: string) => ({ outcome: "denied", code });
const throws = () => {
  throw new Error("Missing required permission: a handler's own words.");
};
const key = "8c9f0f0e-3c55-4f0e-9a53-0d4f0f5b7a11";
const confirmed = (confirmationText?: string) => ({ confirmation: { confirmed: true, text: confirmationText } });

describe("agent activity reasons", () => {
  it("is a closed set", () => {
    expect(AGENT_ACTIVITY_REASONS).toEqual([
      "access-removed",
      "permission-not-granted",
      "account-mismatch",
      "confirmation-missing",
      "invalid-request",
      "too-many-requests",
      "unavailable",
      "repeated-request",
      "request-failed",
      "other",
    ]);
  });

  it("has no reason when none was stored", () => {
    expect(agentActivityReason("allowed", null)).toBeNull();
    expect(agentActivityReason("denied", null)).toBeNull();
    expect(agentActivityReason("failed", null)).toBeNull();
  });

  it("reads a stored value it does not know as other, never as its text", () => {
    expect(agentActivityReason("denied", "a-retired-refusal")).toBe("other");
    expect(agentActivityReason("denied", "")).toBe("other");
    expect(agentActivityReason("denied", "constructor")).toBe("other");
    expect(agentActivityReason("allowed", "a-later-note")).toBe("other");
  });

  it("reads every operator authority refusal", async () => {
    const expected = {
      "no-membership": "permission-not-granted",
      inactive: "access-removed",
      "not-platform-admin": "permission-not-granted",
      "membership-mismatch": "permission-not-granted",
      "authority-unavailable": "unavailable",
    } satisfies Record<OperatorAuthorityDenialReason, string>;
    for (const [reason, code] of Object.entries(expected)) {
      const operatorAuthority = async () => ({
        kind: "denied" as const,
        reason: reason as OperatorAuthorityDenialReason,
      });
      expect(await auditedReason({ name: operator.name }, { operatorAuthority }), reason).toEqual(denied(code));
    }
    expect(await auditedReason({ name: operator.name })).toEqual(denied("unavailable"));
    const commerceOnly = { ...agent, agentGrant: { ...agent.agentGrant!, scopes: ["inventory:read" as const] } };
    expect(await auditedReason({ name: operator.name }, {}, commerceOnly)).toEqual(denied("permission-not-granted"));
  });

  it("reads missing scopes and permissions", async () => {
    expect(await auditedReason({ name: payout.name })).toEqual(denied("permission-not-granted"));
    const noRole = { ...agent, agentGrant: { ...agent.agentGrant!, rolePermissions: [] } };
    expect(await auditedReason({ name: payout.name }, {}, noRole)).toEqual(denied("permission-not-granted"));
  });

  it("reads calls for another account", async () => {
    expect(await auditedReason({ name: read.name, arguments: { accountId: "account_2" } })).toEqual(
      denied("account-mismatch"),
    );
    expect(await auditedReason({ method: "resources/read", uri: itemUri.replace("{accountId}", "account_2") })).toEqual(
      denied("account-mismatch"),
    );
  });

  it("reads every confirmation refusal", async () => {
    const calls: readonly Call[] = [
      { name: titleBound.name },
      { name: titleBound.name, ...confirmed() },
      { name: titleBound.name, ...confirmed("Something else") },
      { name: titleBound.name, ...confirmed("Synthetic Tool.") },
      { name: titleBound.name, ...confirmed("Synthetic Tool."), arguments: { confirmationText: "Something else" } },
      { name: inputBound.name, ...confirmed("plan_1") },
      { name: inputBound.name, ...confirmed("plan_1"), arguments: { plan: "plan_2" } },
    ];
    for (const call of calls) {
      expect(await auditedReason(call), JSON.stringify(call)).toEqual(denied("confirmation-missing"));
    }
  });

  it("reads invalid requests and repeats", async () => {
    const first = { name: write.name, arguments: { idempotencyKey: "key_1", value: "a" } };
    expect(await auditedReason({ name: read.name, arguments: { unknown: true } })).toEqual(denied("invalid-request"));
    expect(await auditedReason({ name: write.name })).toEqual(denied("invalid-request"));
    for (const idempotencyKey of ["k".repeat(201), "key\u00001"]) {
      expect(await auditedReason({ name: write.name, arguments: { idempotencyKey } })).toEqual(
        denied("invalid-request"),
      );
    }
    expect(await auditedReason({ name: owner.name, arguments: { idempotencyKey: "key_1" } })).toEqual(
      denied("invalid-request"),
    );
    expect(await auditedReason([first, { ...first, arguments: { ...first.arguments, value: "b" } }])).toEqual(
      denied("invalid-request"),
    );
    expect(await auditedReason([first, first])).toEqual({ outcome: "allowed", code: "repeated-request" });
    expect(await auditedReason(first)).toEqual({ outcome: "allowed", code: null });
  });

  it("reads limits and capabilities that could not be served", async () => {
    for (const reason of [MCP_PRINCIPAL_BUSY_REASON, MCP_TOOL_CALLS_BUSY_REASON]) {
      const toolCallLimiter = { acquire: () => ({ allowed: false as const, reason }) };
      expect(await auditedReason({ name: read.name }, { toolCallLimiter }), reason).toEqual(
        denied("too-many-requests"),
      );
    }
    const agentGrantRateLimiter = createAgentGrantRateLimiter({ max: 1, windowMs: 60_000 }, { env: {} });
    const writes = ["key_1", "key_2"].map((idempotencyKey) => ({ name: write.name, arguments: { idempotencyKey } }));
    expect(await auditedReason(writes, { agentGrantRateLimiter })).toEqual(denied("too-many-requests"));

    expect(await auditedReason({ name: read.name }, { toolCallLimiter: { acquire: throws } })).toEqual(
      denied("unavailable"),
    );
    expect(await auditedReason({ name: read.name }, { toolHandlers: {} })).toEqual(denied("unavailable"));
    expect(
      await auditedReason(
        { method: "resources/read", uri: itemUri.replace("{accountId}", "account_1") },
        { resourceHandlers: {} },
      ),
    ).toEqual(denied("unavailable"));
  });

  it("reads a handler's error as a failed request, whatever it says", async () => {
    const failed = { outcome: "failed", code: "request-failed" };
    expect(await auditedReason({ name: read.name }, { toolHandlers: { [read.name]: throws } })).toEqual(failed);
    expect(
      await auditedReason(
        { name: owner.name, arguments: { idempotencyKey: key } },
        { toolHandlers: { [owner.name]: throws } },
      ),
    ).toEqual(failed);
    expect(
      await auditedReason(
        { method: "resources/read", uri: itemUri.replace("{accountId}", "account_1") },
        { resourceHandlers: { [itemUri]: throws } },
      ),
    ).toEqual(failed);
  });

  it("reads a handler's own admission refusal", async () => {
    const refusals = [
      // Payments' refusal for `payments.start-payment-method-setup`.
      ["dryRun is not supported for payment method setup MCP writes yet.", "invalid-request"],
      ["A refusal this set does not know.", "other"],
    ] as const;
    for (const [message, code] of refusals) {
      const refusing = Object.assign(() => ({ ok: true }), {
        admit: async () => {
          throw new Error(message);
        },
      });
      expect(await auditedReason({ name: read.name }, { toolHandlers: { [read.name]: refusing } }), message).toEqual(
        denied(code),
      );
    }
  });
});
