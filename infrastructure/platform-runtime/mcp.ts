import { createHash } from "node:crypto";
import { Hono } from "hono";
import {
  AGENT_OAUTH_COMMERCE_SCOPES,
  type AgentOAuthScope,
  type OperatorAuthority,
  type OperatorAuthorityDecision,
} from "@chase-sets/auth-context";
import type { BcApiModule, BcMcpCapabilities, BcMcpHandlers } from "@chase-sets/bounded-context-module";
import { internalErrorResponse } from "@chase-sets/http/responses";
import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { readCommandKey } from "@chase-sets/primitives/command-key";
import type { TypedUlid } from "@chase-sets/primitives/typed-ids";
import {
  authorizeMcpToolInvocation,
  flattenAvailableMcpResources,
  flattenAvailableMcpTools,
  findMcpTool,
  flattenMcpResources,
  flattenMcpTools,
  getMcpCapabilityAvailability,
  getMcpToolConfirmationExpectedValue,
  isAvailableMcpCapability,
  isOperatorToolAllowed,
  mcpServiceCatalog,
  type McpJsonSchema,
  type McpPermissionBoundary,
  type McpJsonSchemaProperty,
  type McpActor,
  type McpResourceDescriptor,
  type McpServiceDescriptor,
  type McpToolDescriptor,
  type McpToolRisk,
} from "./mcp-contracts";
import type { McpToolCallLease, McpToolCallLimitKind, McpToolCallLimiter } from "./mcp-tool-call-limiter";
import type { ResolvedActor } from "./auth";
import {
  MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION_HEADER,
  MCP_STATELESS_PROTOCOL_VERSION,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  NATIVE_MCP_PROTOCOL_POLICY,
  paramsRecord,
  readMcpHeaderValue,
  resolveMcpRequestProtocol,
  validateMcpRoutingHeaders,
  type McpRequestProtocolContext,
  type McpRequestProtocolFailure,
  negotiateMcpProtocolVersion,
} from "./mcp-protocol";
import {
  createMemoryPlatformIdempotencyStore,
  IDEMPOTENCY_KEY_TOO_OLD,
  IDEMPOTENCY_OUTCOME_UNKNOWN,
  keepFinishedAnswer,
  type PlatformIdempotencyRecord,
  type PlatformIdempotencyStore,
} from "./idempotency";
import { agentGrantIdFromActor, type AgentGrantRateLimiter } from "./agent-guardrails";
import { resolveClientAddress, resolvePublicRequestOrigin } from "./http";
import { isProviderFailure, isProviderOutcomeUnknown, loggableProviderFailure } from "./provider-failure";
import { isInternalFailure, loggableFailure } from "./internal-failure";
import { createMcpHttpOriginPolicyMiddleware, type McpHttpOriginPolicyOptions } from "./mcp-http";
import { mcpWidgetResourceContent, type McpWidgetResourceProvider } from "./mcp-widget-resources";
import { UCP_MCP_APP_RESOURCE_MIME_TYPE, UCP_MCP_RESOURCES } from "./ucp-contracts";

export type McpRuntimeEnv = {
  Variables: {
    actor: ResolvedActor | null;
  };
};

export type { McpClientInfo, McpClientCapabilities, McpRequestProtocolContext } from "./mcp-protocol";

export type McpToolHandlerInput = Readonly<{
  actor: ResolvedActor | null;
  tool: McpToolDescriptor;
  arguments: Readonly<Record<string, unknown>>;
  request: Request;
  protocol: McpRequestProtocolContext;
}>;

export type McpResourceHandlerInput = Readonly<{
  actor: ResolvedActor | null;
  resource: McpResourceDescriptor;
  uri: string;
  request: Request;
  protocol: McpRequestProtocolContext;
}>;

export type McpToolHandler = ((input: McpToolHandlerInput) => Promise<unknown> | unknown) &
  Readonly<{
    admit?: (input: McpToolHandlerInput) => Promise<McpToolHandler>;
    /**
     * For a tool whose answer is good only once or for minutes, such as a link to a hosted page. That answer is
     * not kept: a repeat of a call that succeeded runs this, which makes the answer anew and changes nothing else.
     */
    repeat?: (input: McpToolHandlerInput) => Promise<unknown> | unknown;
  }>;

export type McpResourceHandler = (input: McpResourceHandlerInput) => Promise<unknown> | unknown;

export type McpAuditRecord = Readonly<{
  outcome: "allowed" | "denied" | "failed";
  method: string;
  toolName?: string;
  resourceUri?: string;
  actorId?: string | null;
  accountId?: string | null;
  auditEventName?: string;
  targetType?: string;
  reason?: string;
  sensitiveInputFields?: readonly string[];
  limitKind?: McpToolCallLimitKind;
  agentGrantId?: string | null;
  agentGrantScopes?: readonly string[];
}>;

export type McpAuditSink = (record: McpAuditRecord) => Promise<void> | void;

export type McpIdempotencyRecord = PlatformIdempotencyRecord<unknown>;

export type McpIdempotencyStore = PlatformIdempotencyStore<unknown>;

export type McpExtensionCapabilities = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export type CreateMcpRoutesOptions = Readonly<{
  services?: readonly McpServiceDescriptor[];
  toolHandlers?: Readonly<Record<string, McpToolHandler>>;
  resourceHandlers?: Readonly<Record<string, McpResourceHandler>>;
  widgetResources?: McpWidgetResourceProvider;
  extensionCapabilities?: McpExtensionCapabilities;
  originPolicy?: McpHttpOriginPolicyOptions;
  audit?: McpAuditSink;
  idempotencyStore?: McpIdempotencyStore;
  toolCallLimiter?: McpToolCallLimiter;
  agentGrantRateLimiter?: AgentGrantRateLimiter;
  allowInMemoryIdempotencyStoreForTests?: boolean;
  /** Admits `operator` capabilities; absent, every operator capability is hidden and refused. */
  operatorAuthority?: OperatorAuthority;
}>;

export type McpModuleRuntimeEntry = Readonly<{
  module: Pick<BcApiModule, "contextName" | "mcpCapabilities" | "buildMcpHandlers">;
  services: unknown;
}>;

export type McpModuleRegistration = Readonly<{
  contextName: string;
  capabilities: BcMcpCapabilities;
  handlers: BcMcpHandlers<McpToolHandler, McpResourceHandler>;
}>;

export type McpModuleHandlerComposition = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
  resourceHandlers: Readonly<Record<string, McpResourceHandler>>;
  registrations: readonly McpModuleRegistration[];
}>;

type JsonRpcRequest = Readonly<{
  jsonrpc?: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
}>;

type McpToolCallParams = Readonly<{
  name?: unknown;
  arguments?: unknown;
  confirmation?: unknown;
}>;

type McpResourceReadParams = Readonly<{
  uri?: unknown;
}>;

const JSON_RPC_VERSION = "2.0";
const CANONICAL_OWNER_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MCP_OAUTH_PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
export const MCP_OAUTH_DEFAULT_SCOPES_SUPPORTED = AGENT_OAUTH_COMMERCE_SCOPES;
const MCP_OPERATOR_CAPABILITY_UNAVAILABLE = "This MCP capability is not available to the authenticated actor.";
export const MCP_OAUTH_BEARER_METHODS_SUPPORTED = ["header"] as const;

export type McpOAuthProtectedResourceMetadataRoutesOptions = Readonly<{
  scopesSupported?: readonly string[];
}>;

type McpInputValidationIssue = Readonly<{
  path: string;
  message: string;
  expected?: string;
  actual?: string;
}>;

type ResourceUriMatch = Readonly<{
  resource: McpResourceDescriptor;
  variables: Readonly<Record<string, string>>;
}>;

export function readMcpStringArgument(args: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readMcpTypedIdArgument<Prefix extends string>(
  args: Readonly<Record<string, unknown>>,
  key: string,
  prefix: Prefix,
): TypedUlid<Prefix> {
  return parseTypedIdBoundary(readMcpStringArgument(args, key), prefix, key);
}

export function readOptionalMcpTypedIdArgument<Prefix extends string>(
  args: Readonly<Record<string, unknown>>,
  key: string,
  prefix: Prefix,
): TypedUlid<Prefix> | null {
  const value = readMcpStringArgument(args, key);
  if (value === null) {
    return null;
  }

  return readMcpTypedIdArgument(args, key, prefix);
}

export function ensureMcpActorAccount(
  actor: ResolvedActor | null,
  accountId: string | null,
  options: Readonly<{ accountIdArgumentName?: string }> = {},
): ResolvedActor {
  const accountIdArgumentName = options.accountIdArgumentName ?? "accountId";

  if (!actor?.accountId) {
    throw new Error("An account-scoped actor is required.");
  }

  if (!accountId) {
    throw new Error(`${accountIdArgumentName} is required.`);
  }

  const parsedAccountId = parseTypedIdBoundary(accountId, "acc", accountIdArgumentName);

  if (actor.accountId !== parsedAccountId) {
    throw new Error(`${accountIdArgumentName} must match the authenticated actor account.`);
  }

  return actor;
}

function toMcpActor(actor: ResolvedActor | null): McpActor | null {
  if (!actor) {
    return null;
  }

  return {
    actorId: actor.userId,
    accountId: actor.accountId,
    permissions: actor.permissions,
    agentGrant: actor.agentGrant,
  };
}

function jsonRpcResult(id: JsonRpcRequest["id"], result: unknown) {
  return {
    jsonrpc: JSON_RPC_VERSION,
    id: id ?? null,
    result,
  };
}

function jsonRpcError(id: JsonRpcRequest["id"], code: number, message: string, data?: unknown) {
  return {
    jsonrpc: JSON_RPC_VERSION,
    id: id ?? null,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  };
}

function normalizeMcpOrigin(request: Request) {
  return resolvePublicRequestOrigin(request).replace(/\/+$/, "");
}

function mcpProtectedResourceMetadata(request: Request, options: McpOAuthProtectedResourceMetadataRoutesOptions = {}) {
  const origin = normalizeMcpOrigin(request);
  return {
    resource: `${origin}/mcp`,
    // RFC 9728 clients append the RFC 8414 well-known suffix to this issuer, so it is the exact value the UCP OAuth
    // authorization-server metadata publishes as `issuer`: the public request origin.
    authorization_servers: [resolvePublicRequestOrigin(request)],
    scopes_supported: options.scopesSupported ?? MCP_OAUTH_DEFAULT_SCOPES_SUPPORTED,
    bearer_methods_supported: MCP_OAUTH_BEARER_METHODS_SUPPORTED,
  };
}

function mcpProtectedResourceMetadataUrl(request: Request) {
  return `${normalizeMcpOrigin(request)}${MCP_OAUTH_PROTECTED_RESOURCE_METADATA_PATH}`;
}

function mcpProtectedResourceChallenge(request: Request, scopes: readonly string[] = []) {
  const scope = scopes.length > 0 ? `, scope="${scopes.join(" ")}"` : "";
  return `Bearer resource_metadata="${mcpProtectedResourceMetadataUrl(request)}"${scope}`;
}

export function createMcpOAuthProtectedResourceMetadataRoutes(
  options: McpOAuthProtectedResourceMetadataRoutesOptions = {},
) {
  const app = new Hono();

  app.get("/oauth-protected-resource", (c) => c.json(mcpProtectedResourceMetadata(c.req.raw, options)));

  return app;
}

function mcpToolSuccessResult(result: unknown) {
  const structuredContent = result === undefined ? null : result;
  return jsonRpcResult(null, {
    structuredContent,
    content: [
      {
        type: "text",
        text: JSON.stringify(structuredContent),
      },
    ],
  });
}

function mcpToolErrorResult(text: string) {
  return jsonRpcResult(null, {
    isError: true,
    content: [
      {
        type: "text",
        text,
      },
    ],
  });
}

function publicAvailableMcpServices(services: readonly McpServiceDescriptor[]): McpServiceDescriptor[] {
  return services
    .map((serviceDescriptor) => ({
      ...serviceDescriptor,
      tools: serviceDescriptor.tools.filter(
        (tool) => tool.permissionBoundary.scope === "public" && isAvailableMcpCapability(tool),
      ),
      resources: serviceDescriptor.resources.filter(
        (resource) => resource.permissionBoundary.scope === "public" && isAvailableMcpCapability(resource),
      ),
    }))
    .filter((serviceDescriptor) => serviceDescriptor.tools.length > 0 || serviceDescriptor.resources.length > 0);
}

function mcpProtectedInvocationAuthenticationRequiredResponse(id: JsonRpcRequest["id"] = null) {
  return jsonRpcError(id, -32001, "An authenticated actor is required.");
}

function requireMcpDiscoveryActor(actor: ResolvedActor | null | undefined) {
  return actor ? null : mcpProtectedInvocationAuthenticationRequiredResponse();
}

type RequestOperatorAuthority = () => Promise<OperatorAuthorityDecision>;

type McpCapabilityBoundary = Readonly<{ risk: McpToolRisk; permissionBoundary: McpPermissionBoundary }>;

type McpCapabilityAdmission =
  | Readonly<{ allowed: true; actor: ResolvedActor | null }>
  | Readonly<{ allowed: false; reason: string }>;

async function evaluateOperatorAuthority(
  port: OperatorAuthority | undefined,
  actor: ResolvedActor | null,
): Promise<OperatorAuthorityDecision> {
  if (!actor) return { kind: "denied", reason: "no-membership" };
  if (!port) return { kind: "denied", reason: "authority-unavailable" };
  try {
    return await port(actor);
  } catch {
    return { kind: "denied", reason: "authority-unavailable" };
  }
}

// Evaluated lazily and at most once per request, however many operator capabilities the request touches.
function createRequestOperatorAuthority(
  port: OperatorAuthority | undefined,
  actor: ResolvedActor | null,
): RequestOperatorAuthority {
  let decision: Promise<OperatorAuthorityDecision> | undefined;
  return () => (decision ??= evaluateOperatorAuthority(port, actor));
}

// An admitted operator capability runs with a per-call actor whose role comes from the operator authority and
// whose permissions come from the role table. Other capabilities keep the request actor.
async function admitMcpCapability(
  capability: McpCapabilityBoundary,
  actor: ResolvedActor | null,
  operatorAuthority: RequestOperatorAuthority,
): Promise<McpCapabilityAdmission> {
  if (capability.permissionBoundary.scope !== "operator") {
    return { allowed: true, actor };
  }
  const admission = await isOperatorToolAllowed(capability, toMcpActor(actor), operatorAuthority);
  if (!admission.allowed || !actor) {
    return { allowed: false, reason: admission.allowed ? "operator-actor-required" : admission.reason };
  }
  return {
    allowed: true,
    actor: {
      ...actor,
      roleKey: admission.roleKey,
      permissions: admission.permissions,
      operatorAuthorityGranted: true,
    },
  };
}

function resourceCapability(resource: McpResourceDescriptor): McpCapabilityBoundary {
  return { risk: "read", permissionBoundary: resource.permissionBoundary };
}

async function filterVisible<T>(items: readonly T[], isVisible: (item: T) => Promise<boolean>): Promise<T[]> {
  const visible = await Promise.all(items.map(isVisible));
  return items.filter((_, index) => visible[index]);
}

async function mcpServicesVisibleToActor(
  services: readonly McpServiceDescriptor[],
  actor: ResolvedActor | null | undefined,
  operatorAuthority: RequestOperatorAuthority,
): Promise<readonly McpServiceDescriptor[]> {
  if (!actor) {
    return publicAvailableMcpServices(services);
  }

  const grantedScopes = actor.agentGrant ? new Set(actor.agentGrant.scopes) : null;
  const isVisible = async (capability: McpCapabilityBoundary) => {
    if (capability.permissionBoundary.scope === "operator") {
      return (await admitMcpCapability(capability, actor, operatorAuthority)).allowed;
    }
    return (
      grantedScopes === null ||
      (capability.permissionBoundary.requiredPermissions.every((permission) =>
        actor.permissions.includes(permission),
      ) &&
        (capability.permissionBoundary.requiredScopes ?? []).every((scope) => grantedScopes.has(scope)))
    );
  };
  const visible = await Promise.all(
    services.map(async (serviceDescriptor) => ({
      ...serviceDescriptor,
      tools: await filterVisible(serviceDescriptor.tools, isVisible),
      resources: await filterVisible(serviceDescriptor.resources, (resource) =>
        isVisible(resourceCapability(resource)),
      ),
    })),
  );

  return visible.filter(
    (serviceDescriptor) => serviceDescriptor.tools.length > 0 || serviceDescriptor.resources.length > 0,
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  return true;
}

function nativeMcpProtocolError(id: JsonRpcRequest["id"], failure: McpRequestProtocolFailure) {
  const code =
    failure.kind === "unsupported-version" ? -32004 : failure.kind === "invalid-stateless-params" ? -32602 : -32001;
  return jsonRpcError(
    id,
    code,
    failure.message,
    failure.kind === "unsupported-version"
      ? { requestedVersion: failure.requestedVersion, supportedVersions: failure.supportedVersions }
      : undefined,
  );
}

function normalizeArguments(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

function protectedToolRequiresAuthentication(
  actor: ResolvedActor | null,
  params: McpToolCallParams,
  services: readonly McpServiceDescriptor[],
) {
  if (actor || typeof params.name !== "string") {
    return false;
  }

  const tool = findMcpTool(params.name, services);
  return Boolean(tool && tool.permissionBoundary.scope !== "public");
}

function protectedResourceRequiresAuthentication(
  actor: ResolvedActor | null,
  params: McpResourceReadParams,
  services: readonly McpServiceDescriptor[],
) {
  if (actor || typeof params.uri !== "string") {
    return false;
  }

  const resourceMatch =
    flattenMcpResources(services)
      .map((candidate) => matchResourceUri(candidate, params.uri as string))
      .find((candidate) => candidate !== null) ?? null;
  return Boolean(resourceMatch && resourceMatch.resource.permissionBoundary.scope !== "public");
}

function typeName(value: unknown) {
  if (value === null) {
    return "null";
  }

  if (Array.isArray(value)) {
    return "array";
  }

  return typeof value;
}

type McpJsonSchemaPrimitiveType = Extract<McpJsonSchemaProperty["type"], string>;

function validatePrimitiveType(value: unknown, expected: McpJsonSchemaPrimitiveType) {
  switch (expected) {
    case "array":
      return Array.isArray(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return isRecord(value);
    case "boolean":
    case "string":
      return typeof value === expected;
  }
}

function validateSchemaProperty(
  value: unknown,
  schema: McpJsonSchemaProperty,
  path: string,
): McpInputValidationIssue[] {
  if (schema.anyOf && !schema.anyOf.some((branch) => validateSchemaProperty(value, branch, path).length === 0)) {
    return [{ path, message: schema.description, expected: "one of the allowed shapes", actual: typeName(value) }];
  }
  if (schema.type === undefined) return [];

  // A nullable type is the tuple `[<T>, "null"]`; `null` passes only there.
  const nullable = typeof schema.type !== "string";
  const type = typeof schema.type === "string" ? schema.type : schema.type[0];
  if (value === null && nullable) {
    return [];
  }

  if (!validatePrimitiveType(value, type)) {
    const expected = nullable ? `${type} or null` : type;
    return [
      {
        path,
        message: `Expected ${expected}.`,
        expected,
        actual: typeName(value),
      },
    ];
  }

  const issues: McpInputValidationIssue[] = [];

  if (schema.enum && typeof value === "string" && !schema.enum.includes(value)) {
    issues.push({
      path,
      message: `Expected one of: ${schema.enum.join(", ")}.`,
      expected: schema.enum.join(" | "),
      actual: value,
    });
  }

  if (type === "array" && schema.items) {
    (value as readonly unknown[]).forEach((item, index) => {
      issues.push(...validateSchemaProperty(item, schema.items as McpJsonSchemaProperty, `${path}[${index}]`));
    });
  }

  if (type === "object" && (schema.properties || schema.additionalProperties !== undefined)) {
    issues.push(
      ...validateObjectProperties(
        value as Readonly<Record<string, unknown>>,
        {
          additionalProperties: schema.additionalProperties,
          properties: schema.properties ?? {},
          required: schema.required,
        },
        path,
      ),
    );
  }

  return issues;
}

function validateObjectProperties(
  value: Readonly<Record<string, unknown>>,
  schema: Pick<McpJsonSchema, "properties" | "required"> & Pick<McpJsonSchemaProperty, "additionalProperties">,
  basePath = "",
): McpInputValidationIssue[] {
  const issues: McpInputValidationIssue[] = [];
  const properties = schema.properties;

  for (const field of schema.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      issues.push({
        path: basePath ? `${basePath}.${field}` : field,
        message: "Required field is missing.",
        expected: "present",
        actual: "missing",
      });
    }
  }

  if (schema.additionalProperties === false || typeof schema.additionalProperties === "object") {
    for (const field of Object.keys(value)) {
      if (!Object.prototype.hasOwnProperty.call(properties, field)) {
        const path = basePath ? `${basePath}.${field}` : field;
        if (schema.additionalProperties === false) {
          issues.push({ path, message: "Unexpected field." });
        } else {
          issues.push(...validateSchemaProperty(value[field], schema.additionalProperties, path));
        }
      }
    }
  }

  for (const [field, propertySchema] of Object.entries(properties)) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      continue;
    }

    issues.push(...validateSchemaProperty(value[field], propertySchema, basePath ? `${basePath}.${field}` : field));
  }

  return issues;
}

function validateToolArguments(schema: McpJsonSchema, value: unknown): McpInputValidationIssue[] {
  if (value === undefined) {
    return validateObjectProperties({}, schema);
  }

  if (!isRecord(value)) {
    return [
      {
        path: "$",
        message: "Expected object.",
        expected: "object",
        actual: typeName(value),
      },
    ];
  }

  return validateObjectProperties(value, schema);
}

function formatToolArgumentValidationDiagnostic(reason: string, issues: readonly McpInputValidationIssue[]) {
  if (issues.length === 0) {
    return reason;
  }

  const details = issues
    .map((issue) => {
      const expected = issue.expected ? ` Expected ${issue.expected}.` : "";
      const actual = issue.actual ? ` Actual ${issue.actual}.` : "";
      return `${issue.path}: ${issue.message}${expected}${actual}`;
    })
    .join(" ");
  return `${reason} ${details}`;
}

function normalizeConfirmation(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return {
      confirmed: false,
      text: null,
    };
  }

  const confirmation = value as Readonly<Record<string, unknown>>;
  return {
    confirmed: confirmation.confirmed === true,
    text:
      typeof confirmation.text === "string"
        ? confirmation.text
        : typeof confirmation.confirmationText === "string"
          ? confirmation.confirmationText
          : null,
  };
}

function idempotencyKeyRefusal(tool: McpToolDescriptor, args: Readonly<Record<string, unknown>>): string | null {
  if (tool.guardrails.idempotencyKey !== "required") return null;
  if (typeof args.idempotencyKey !== "string" || args.idempotencyKey.trim().length === 0) {
    return "An idempotency key is required for this MCP tool.";
  }
  return readCommandKey(args.idempotencyKey).error;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }

  return JSON.stringify(value) ?? "null";
}

function mcpIdempotencyKey(toolName: string, args: Readonly<Record<string, unknown>>, actor: ResolvedActor | null) {
  const digest = createHash("sha256")
    .update(
      stableJson({
        transport: "native-mcp",
        toolName,
        tenantId: actor?.tenantId ?? "anonymous",
        accountId: actor?.accountId ?? "anonymous",
        idempotencyKey: typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : "",
      }),
    )
    .digest("base64url");
  return `mcp:${digest}`;
}

function mcpToolRequestHash(toolName: string, args: Readonly<Record<string, unknown>>) {
  const { idempotencyKey: _idempotencyKey, ...requestArguments } = args;
  return createHash("sha256")
    .update(
      stableJson({
        method: "tools/call",
        name: toolName,
        arguments: requestArguments,
      }),
    )
    .digest("base64url");
}

/** What is kept in place of an answer that a repeat makes anew. */
const ANSWER_NOT_KEPT =
  "This request was already done, and its answer could be used only once. Send it again with a new idempotency key.";

/** Whether a kept answer says that the call succeeded. A refusal is repeated as it was. */
function saysItSucceeded(kept: ReturnType<typeof jsonRpcResult>) {
  const { isError, content } = kept.result as Readonly<{ isError?: boolean; content?: readonly { text?: string }[] }>;
  return !isError || content?.[0]?.text === ANSWER_NOT_KEPT;
}

function createMemoryMcpIdempotencyStore(): McpIdempotencyStore {
  return createMemoryPlatformIdempotencyStore();
}

function isMcpTestRuntime() {
  return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

function resolveMcpIdempotencyStore(options: CreateMcpRoutesOptions): McpIdempotencyStore {
  if (options.idempotencyStore) {
    return options.idempotencyStore;
  }

  if (
    isMcpTestRuntime() ||
    (options.allowInMemoryIdempotencyStoreForTests === true && process.env.NODE_ENV !== "production")
  ) {
    return createMemoryMcpIdempotencyStore();
  }

  throw new Error(
    "Native MCP routes require a durable idempotencyStore. Bootstrap platformUcpRuntimeSchemaSql and pass createPostgresUcpIdempotencyStore(...) for production mounts; allowInMemoryIdempotencyStoreForTests is only for isolated tests.",
  );
}

function redactArguments(args: Readonly<Record<string, unknown>>, sensitiveInputFields: readonly string[]) {
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [key, sensitiveInputFields.includes(key) ? "[redacted]" : value]),
  );
}

function toToolListItem(tool: McpToolDescriptor) {
  const confirmationExpectedValue = getMcpToolConfirmationExpectedValue(tool);
  const readOnlyHint = tool.risk === "read";

  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    annotations: {
      readOnlyHint,
      destructiveHint: tool.risk === "destructive",
      ...(!readOnlyHint && tool.guardrails.idempotencyKey === "required" ? { idempotentHint: true } : {}),
      serviceId: tool.serviceId,
      availability: getMcpCapabilityAvailability(tool),
      risk: tool.risk,
      requiredPermissions: tool.permissionBoundary.requiredPermissions,
      requiredScopes: tool.permissionBoundary.requiredScopes ?? [],
      accountScoped: tool.permissionBoundary.accountScoped,
      confirmationRequired: tool.guardrails.confirmation.required,
      confirmationMatchInputField: tool.guardrails.confirmation.matchInputField ?? null,
      confirmationMatchInputValue: tool.guardrails.confirmation.matchInputValue ?? null,
      confirmationExpectedValue,
      idempotencyKey: tool.guardrails.idempotencyKey,
      dryRunSupported: tool.guardrails.dryRunSupported,
      auditEventName: tool.audit.eventName,
      expectedUsage: tool.expectedUsage,
    },
  };
}

function toResourceListItem(resource: McpResourceDescriptor) {
  return {
    uriTemplate: resource.uriTemplate,
    ...(isWidgetResource(resource) ? { uri: resource.uriTemplate, mimeType: UCP_MCP_APP_RESOURCE_MIME_TYPE } : {}),
    name: resource.title,
    title: resource.title,
    description: resource.description,
    annotations: {
      serviceId: resource.serviceId,
      availability: getMcpCapabilityAvailability(resource),
      requiredPermissions: resource.permissionBoundary.requiredPermissions,
      requiredScopes: resource.permissionBoundary.requiredScopes ?? [],
      accountScoped: resource.permissionBoundary.accountScoped,
      expectedUsage: resource.expectedUsage,
    },
  };
}

const widgetResourceUris: ReadonlySet<string> = new Set(UCP_MCP_RESOURCES.map((resource) => resource.uri));

/** MCP Apps widgets are served only from built HTML; without it they stay unavailable. */
function isWidgetResource(resource: McpResourceDescriptor) {
  return widgetResourceUris.has(resource.uriTemplate);
}

function mcpServerInfo() {
  return {
    name: "chase-sets-platform",
    version: "0.1.0",
  };
}

function mcpServerCapabilities(extensionCapabilities: McpExtensionCapabilities) {
  return {
    tools: {},
    resources: {},
    extensions: extensionCapabilities,
  };
}

function mcpServerDiscovery(extensionCapabilities: McpExtensionCapabilities) {
  return {
    protocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
    serverInfo: mcpServerInfo(),
    capabilities: mcpServerCapabilities(extensionCapabilities),
  };
}

/** The segment's text, or null when its percent-encoding is broken. */
function decodeUriSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function matchResourceUri(resource: McpResourceDescriptor, uri: string): ResourceUriMatch | null {
  const templateSegments = resource.uriTemplate.split("/");
  const uriSegments = uri.split("/");

  if (templateSegments.length !== uriSegments.length) {
    return null;
  }

  const variables: Record<string, string> = {};

  for (let index = 0; index < templateSegments.length; index += 1) {
    const templateSegment = templateSegments[index];
    const uriSegment = uriSegments[index];
    const variableMatch = /^\{([^}]+)\}$/.exec(templateSegment);

    if (variableMatch) {
      const value = decodeUriSegment(uriSegment);
      if (value === null) {
        return null;
      }
      variables[variableMatch[1]] = value;
      continue;
    }

    if (templateSegment !== uriSegment) {
      return null;
    }
  }

  return {
    resource,
    variables,
  };
}

function validateToolAccountOwnership(
  tool: McpToolDescriptor,
  actor: ResolvedActor | null,
  args: Readonly<Record<string, unknown>>,
) {
  if (!tool.permissionBoundary.accountScoped || typeof args.accountId !== "string") {
    return null;
  }

  if (args.accountId === actor?.accountId) {
    return null;
  }

  return "MCP tool accountId must match the authenticated actor account.";
}

function validateResourceAccountOwnership(
  resource: McpResourceDescriptor,
  actor: ResolvedActor | null,
  variables: Readonly<Record<string, string>>,
) {
  if (!resource.permissionBoundary.accountScoped || !variables.accountId) {
    return null;
  }

  if (variables.accountId === actor?.accountId) {
    return null;
  }

  return "MCP resource accountId must match the authenticated actor account.";
}

function mcpAuditActor(actor: ResolvedActor | null) {
  return {
    actorId: actor?.userId ?? null,
    accountId: actor?.accountId ?? null,
    agentGrantId: actor?.agentGrant?.grantId ?? agentGrantIdFromActor(actor),
    agentGrantScopes: actor?.agentGrant?.scopes,
  };
}

async function audit(sink: McpAuditSink | undefined, record: McpAuditRecord) {
  await sink?.(record);
}

async function auditBestEffort(sink: McpAuditSink | undefined, record: McpAuditRecord) {
  await Promise.resolve(sink?.(record)).catch(() => undefined);
}

function mcpToolLimitKind(tool: McpToolDescriptor, services: readonly McpServiceDescriptor[]): McpToolCallLimitKind {
  const service = services.find((candidate) => candidate.serviceId === tool.serviceId);
  if (service?.kind === "external-provider") {
    return "external-provider";
  }

  return tool.risk === "read" ? "read" : "write";
}

async function acquireMcpToolCallLease(
  limiter: McpToolCallLimiter | undefined,
  request: Request,
  tool: McpToolDescriptor,
  actor: ResolvedActor | null,
  services: readonly McpServiceDescriptor[],
): Promise<
  | Readonly<{
      allowed: true;
      lease?: McpToolCallLease;
      limitKind: McpToolCallLimitKind;
    }>
  | Readonly<{
      allowed: false;
      reason: string;
      limitKind: McpToolCallLimitKind;
    }>
> {
  const limitKind = mcpToolLimitKind(tool, services);
  if (!limiter) {
    return { allowed: true, limitKind };
  }

  try {
    const result = await limiter.acquire({
      transport: "native-mcp",
      toolName: tool.name,
      limitKind,
      grantId: agentGrantIdFromActor(actor),
      actorId: actor?.userId ?? null,
      accountId: actor?.accountId ?? null,
      clientAddress: resolveClientAddress(request),
    });

    return result.allowed
      ? { allowed: true, lease: result.lease, limitKind }
      : { allowed: false, reason: result.reason, limitKind };
  } catch {
    return { allowed: false, reason: "MCP tool call limiter is unavailable.", limitKind };
  }
}

function normalizeMcpCapabilities(capabilities: BcMcpCapabilities | undefined): Required<BcMcpCapabilities> {
  return {
    tools: capabilities?.tools ?? [],
    resources: capabilities?.resources ?? [],
  };
}

function duplicateMessage(kind: "tool" | "resource" | "tool handler" | "resource handler", key: string) {
  return `Duplicate MCP ${kind} '${key}'.`;
}

export function validateMcpModuleRegistrations(
  registrations: readonly McpModuleRegistration[],
  services: readonly McpServiceDescriptor[] = mcpServiceCatalog,
): readonly string[] {
  const errors: string[] = [];
  const toolDescriptors = new Map(flattenMcpTools(services).map((tool) => [tool.name, tool]));
  const resourceDescriptors = new Map(
    flattenMcpResources(services).map((resource) => [resource.uriTemplate, resource]),
  );
  const contextNames = new Set(registrations.map((registration) => registration.contextName));
  const declaredTools = new Map<string, string>();
  const declaredResources = new Map<string, string>();
  const toolHandlers = new Map<string, string>();
  const resourceHandlers = new Map<string, string>();

  for (const registration of registrations) {
    const capabilities = normalizeMcpCapabilities(registration.capabilities);
    const moduleToolNames = new Set(capabilities.tools.map((tool) => tool.name));
    const moduleResourceTemplates = new Set(capabilities.resources.map((resource) => resource.uriTemplate));

    for (const tool of capabilities.tools) {
      if (declaredTools.has(tool.name)) {
        errors.push(duplicateMessage("tool", tool.name));
      }
      declaredTools.set(tool.name, registration.contextName);

      const descriptor = toolDescriptors.get(tool.name);
      if (!descriptor) {
        errors.push(`Context '${registration.contextName}' declares unknown MCP tool '${tool.name}'.`);
      } else if (descriptor.serviceId !== registration.contextName) {
        errors.push(
          `Context '${registration.contextName}' declares MCP tool '${tool.name}' owned by context '${descriptor.serviceId}'.`,
        );
      }
    }

    for (const resource of capabilities.resources) {
      if (declaredResources.has(resource.uriTemplate)) {
        errors.push(duplicateMessage("resource", resource.uriTemplate));
      }
      declaredResources.set(resource.uriTemplate, registration.contextName);

      const descriptor = resourceDescriptors.get(resource.uriTemplate);
      if (!descriptor) {
        errors.push(`Context '${registration.contextName}' declares unknown MCP resource '${resource.uriTemplate}'.`);
      } else if (descriptor.serviceId !== registration.contextName) {
        errors.push(
          `Context '${registration.contextName}' declares MCP resource '${resource.uriTemplate}' owned by context '${descriptor.serviceId}'.`,
        );
      }
    }

    for (const handlerName of Object.keys(registration.handlers.toolHandlers ?? {})) {
      if (toolHandlers.has(handlerName)) {
        errors.push(duplicateMessage("tool handler", handlerName));
      }
      toolHandlers.set(handlerName, registration.contextName);

      if (!moduleToolNames.has(handlerName)) {
        errors.push(
          `Context '${registration.contextName}' registers MCP tool handler '${handlerName}' without declaring it in mcpCapabilities.tools.`,
        );
      }
    }

    for (const handlerName of Object.keys(registration.handlers.resourceHandlers ?? {})) {
      if (resourceHandlers.has(handlerName)) {
        errors.push(duplicateMessage("resource handler", handlerName));
      }
      resourceHandlers.set(handlerName, registration.contextName);

      if (!moduleResourceTemplates.has(handlerName)) {
        errors.push(
          `Context '${registration.contextName}' registers MCP resource handler '${handlerName}' without declaring it in mcpCapabilities.resources.`,
        );
      }
    }
  }

  for (const tool of flattenAvailableMcpTools(services).filter((candidate) => contextNames.has(candidate.serviceId))) {
    if (!declaredTools.has(tool.name)) {
      errors.push(
        `Available MCP tool '${tool.name}' is owned by mounted context '${tool.serviceId}' but no module declares it.`,
      );
      continue;
    }

    if (declaredTools.get(tool.name) !== tool.serviceId) {
      errors.push(
        `Available MCP tool '${tool.name}' is owned by mounted context '${tool.serviceId}' but declared by context '${declaredTools.get(
          tool.name,
        )}'.`,
      );
      continue;
    }

    if (!toolHandlers.has(tool.name)) {
      errors.push(`Available MCP tool '${tool.name}' is declared but no handler is registered.`);
    }
  }

  for (const resource of flattenAvailableMcpResources(services).filter((candidate) =>
    contextNames.has(candidate.serviceId),
  )) {
    if (!declaredResources.has(resource.uriTemplate)) {
      errors.push(
        `Available MCP resource '${resource.uriTemplate}' is owned by mounted context '${resource.serviceId}' but no module declares it.`,
      );
      continue;
    }

    if (declaredResources.get(resource.uriTemplate) !== resource.serviceId) {
      errors.push(
        `Available MCP resource '${resource.uriTemplate}' is owned by mounted context '${resource.serviceId}' but declared by context '${declaredResources.get(
          resource.uriTemplate,
        )}'.`,
      );
      continue;
    }

    if (!resourceHandlers.has(resource.uriTemplate)) {
      errors.push(`Available MCP resource '${resource.uriTemplate}' is declared but no handler is registered.`);
    }
  }

  for (const [handlerName, contextName] of toolHandlers) {
    const descriptor = toolDescriptors.get(handlerName);
    if (descriptor && !isAvailableMcpCapability(descriptor)) {
      errors.push(`Context '${contextName}' registers handler '${handlerName}' for a planned MCP tool.`);
    }
  }

  for (const [handlerName, contextName] of resourceHandlers) {
    const descriptor = resourceDescriptors.get(handlerName);
    if (descriptor && !isAvailableMcpCapability(descriptor)) {
      errors.push(`Context '${contextName}' registers handler '${handlerName}' for a planned MCP resource.`);
    }
  }

  return errors;
}

export function buildMcpHandlersFromModules(
  modules: readonly McpModuleRuntimeEntry[],
  services: readonly McpServiceDescriptor[] = mcpServiceCatalog,
): McpModuleHandlerComposition {
  const registrations = modules.flatMap((entry): readonly McpModuleRegistration[] => {
    if (!entry.module.mcpCapabilities && !entry.module.buildMcpHandlers) {
      return [];
    }

    return [
      {
        contextName: entry.module.contextName,
        capabilities: entry.module.mcpCapabilities ?? {},
        handlers: (entry.module.buildMcpHandlers?.(entry.services as never) ?? {}) as BcMcpHandlers<
          McpToolHandler,
          McpResourceHandler
        >,
      },
    ];
  });
  const errors = validateMcpModuleRegistrations(registrations, services);
  if (errors.length > 0) {
    throw new Error(`Invalid MCP module registration:\n- ${errors.join("\n- ")}`);
  }

  const toolHandlers = Object.fromEntries(
    registrations.flatMap((registration) => Object.entries(registration.handlers.toolHandlers ?? {})),
  );
  const resourceHandlers = Object.fromEntries(
    registrations.flatMap((registration) => Object.entries(registration.handlers.resourceHandlers ?? {})),
  );

  return {
    toolHandlers,
    resourceHandlers,
    registrations,
  };
}

async function callTool(
  request: Request,
  requestActor: ResolvedActor | null,
  protocol: McpRequestProtocolContext,
  params: McpToolCallParams,
  options: Required<Pick<CreateMcpRoutesOptions, "services" | "toolHandlers" | "idempotencyStore">> &
    Pick<CreateMcpRoutesOptions, "audit" | "toolCallLimiter" | "agentGrantRateLimiter"> &
    Readonly<{
      operatorAuthority: RequestOperatorAuthority;
      onScopeChallenge?: (scopes: readonly AgentOAuthScope[]) => void;
    }>,
) {
  if (typeof params.name !== "string") {
    return jsonRpcError(null, -32602, "Tool name is required.");
  }

  const tool = findMcpTool(params.name, options.services);
  if (!tool) {
    return jsonRpcError(null, -32602, `Unknown MCP tool '${params.name}'.`);
  }

  const admission = await admitMcpCapability(tool, requestActor, options.operatorAuthority);
  if (!admission.allowed) {
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(requestActor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: admission.reason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });
    return mcpToolErrorResult(MCP_OPERATOR_CAPABILITY_UNAVAILABLE);
  }
  const actor = admission.actor;

  const validationIssues = validateToolArguments(tool.inputSchema, params.arguments);
  if (validationIssues.length > 0) {
    const reason = "Invalid MCP tool arguments.";
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });

    return mcpToolErrorResult(formatToolArgumentValidationDiagnostic(reason, validationIssues));
  }

  const args = normalizeArguments(params.arguments);
  if (
    tool.guardrails.idempotencyAuthority === "owner" &&
    (typeof args.idempotencyKey !== "string" || !CANONICAL_OWNER_UUID_V4.test(args.idempotencyKey))
  ) {
    const reason = "Owner-authoritative tools require a canonical UUIDv4 idempotency key.";
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason,
      sensitiveInputFields: [...new Set([...tool.audit.sensitiveInputFields, "idempotencyKey"])],
    });
    return mcpToolErrorResult(reason);
  }
  const confirmation = normalizeConfirmation(
    params.confirmation ?? {
      confirmed: args.confirmed,
      text: args.confirmationText,
    },
  );
  const authorization = authorizeMcpToolInvocation(tool, toMcpActor(actor), confirmation, args);

  if (!authorization.allowed) {
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: authorization.reason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });
    if (authorization.missingScopes && authorization.missingScopes.length > 0) {
      options.onScopeChallenge?.(authorization.missingScopes);
      return jsonRpcError(null, -32001, authorization.reason, { missingScopes: authorization.missingScopes });
    }

    return mcpToolErrorResult(authorization.reason);
  }

  const accountOwnershipReason = validateToolAccountOwnership(tool, actor, args);
  if (accountOwnershipReason) {
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: accountOwnershipReason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });

    return mcpToolErrorResult(accountOwnershipReason);
  }

  const keyRefusal = idempotencyKeyRefusal(tool, args);
  if (keyRefusal) {
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: keyRefusal,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });

    return mcpToolErrorResult(keyRefusal);
  }

  const agentGrantRateLimit =
    tool.guardrails.idempotencyKey === "required"
      ? enforceMcpAgentGrantRateLimit(options.agentGrantRateLimiter, tool.name, actor)
      : null;
  if (agentGrantRateLimit) {
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: agentGrantRateLimit,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
      limitKind: "write",
    });

    return mcpToolErrorResult(agentGrantRateLimit);
  }

  let handler = options.toolHandlers[tool.name];
  if (handler?.admit) {
    try {
      handler = await handler.admit({ actor, tool, arguments: args, request, protocol });
    } catch (error) {
      const { answer, reason } = describeMcpFailure(`tool ${tool.name}`, error, "Tool admission refused.");
      await audit(options.audit, {
        outcome: "denied",
        method: "tools/call",
        toolName: tool.name,
        ...mcpAuditActor(actor),
        auditEventName: tool.audit.eventName,
        targetType: tool.audit.targetType,
        reason,
        sensitiveInputFields: tool.audit.sensitiveInputFields,
      });
      return mcpToolErrorResult(answer);
    }
  }

  const idempotency =
    tool.guardrails.idempotencyKey === "required" && tool.guardrails.idempotencyAuthority === "platform"
      ? {
          key: mcpIdempotencyKey(tool.name, args, actor),
          requestHash: mcpToolRequestHash(tool.name, args),
        }
      : null;
  let reservedIdempotency: McpIdempotencyRecord | null = null;
  let isRepeat = false;
  if (idempotency) {
    const reservation = await options.idempotencyStore.reserve({
      key: idempotency.key,
      requestHash: idempotency.requestHash,
      createdAt: new Date().toISOString(),
    });
    if (reservation.outcome === "completed") {
      const kept = reservation.record.response as ReturnType<typeof jsonRpcResult> | null;
      isRepeat = handler?.repeat !== undefined && kept !== null && saysItSucceeded(kept);
      if (kept && !isRepeat) {
        await auditBestEffort(options.audit, {
          outcome: "allowed",
          method: "tools/call",
          toolName: tool.name,
          ...mcpAuditActor(actor),
          auditEventName: tool.audit.eventName,
          targetType: tool.audit.targetType,
          reason: "idempotency-replay",
          sensitiveInputFields: tool.audit.sensitiveInputFields,
        });

        return kept;
      }
    }

    if (reservation.outcome === "pending") {
      return mcpToolErrorResult("A matching MCP tool call is already in progress. Retry later.");
    }

    if (reservation.outcome !== "reserved" && !isRepeat) {
      const reason =
        reservation.outcome === "conflict"
          ? "Idempotency key was already used with different MCP tool arguments."
          : reservation.outcome === "expired"
            ? IDEMPOTENCY_KEY_TOO_OLD
            : IDEMPOTENCY_OUTCOME_UNKNOWN;
      await audit(options.audit, {
        outcome: "denied",
        method: "tools/call",
        toolName: tool.name,
        ...mcpAuditActor(actor),
        auditEventName: tool.audit.eventName,
        targetType: tool.audit.targetType,
        reason,
        sensitiveInputFields: tool.audit.sensitiveInputFields,
      });

      return mcpToolErrorResult(reason);
    }

    if (!isRepeat) reservedIdempotency = reservation.record;
  }

  if (!handler) {
    if (idempotency) {
      await options.idempotencyStore.abandon(idempotency);
    }
    const reason = `No runtime handler is registered for MCP tool '${tool.name}'.`;
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });

    return mcpToolErrorResult(
      `${reason} Redacted arguments: ${JSON.stringify(redactArguments(args, tool.audit.sensitiveInputFields))}`,
    );
  }

  const limit = await acquireMcpToolCallLease(options.toolCallLimiter, request, tool, actor, options.services);
  if (!limit.allowed) {
    if (idempotency) {
      await options.idempotencyStore.abandon(idempotency);
    }
    await audit(options.audit, {
      outcome: "denied",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: limit.reason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
      limitKind: limit.limitKind,
    });

    return mcpToolErrorResult(limit.reason);
  }

  try {
    const result = await (isRepeat && handler.repeat ? handler.repeat : handler)({
      actor,
      tool,
      arguments: args,
      request,
      protocol,
    });
    const response = mcpToolSuccessResult(result);
    if (reservedIdempotency) {
      const kept = handler.repeat ? mcpToolErrorResult(ANSWER_NOT_KEPT) : response;
      await keepFinishedAnswer(
        options.idempotencyStore,
        { ...reservedIdempotency, response: kept },
        `MCP tool ${tool.name}`,
      );
    }

    await auditBestEffort(options.audit, {
      outcome: "allowed",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });

    return response;
  } catch (error) {
    const { answer, reason } = describeMcpFailure(`tool ${tool.name}`, error);
    // The change can have been made before a failure of ours, or by a provider that gave no clear answer. Its key stays
    // reserved then.
    const providerFailure = providerFailureOf(error);
    const unconfirmed = providerFailure !== null && isProviderOutcomeUnknown(providerFailure);
    const isOurs = isInternalFailure(error);
    const outcomeUnknown = reservedIdempotency !== null && (unconfirmed || isOurs);
    // An owner's own words for a refusal go to the caller alone. A failure of ours has one reason for every tool.
    const isOwnersRefusal = tool.guardrails.idempotencyAuthority === "owner" && providerFailure === null && !isOurs;
    const said = outcomeUnknown && unconfirmed ? "An outside provider didn't confirm this request." : answer;
    const response = mcpToolErrorResult(outcomeUnknown ? `${said} ${IDEMPOTENCY_OUTCOME_UNKNOWN}` : said);
    if (reservedIdempotency && !outcomeUnknown) {
      await keepFinishedAnswer(options.idempotencyStore, { ...reservedIdempotency, response }, `MCP tool ${tool.name}`);
    }
    await audit(options.audit, {
      outcome: "failed",
      method: "tools/call",
      toolName: tool.name,
      ...mcpAuditActor(actor),
      auditEventName: tool.audit.eventName,
      targetType: tool.audit.targetType,
      reason: isOwnersRefusal ? "owner-command-failed" : reason,
      sensitiveInputFields: tool.audit.sensitiveInputFields,
    });

    return response;
  } finally {
    await Promise.resolve(limit.lease?.release()).catch(() => undefined);
  }
}

/** The provider's failure behind an error: the error itself, or the cause of a tool's own words. */
function providerFailureOf(error: unknown) {
  if (error instanceof Error && isProviderFailure(error.cause)) return error.cause;
  return isProviderFailure(error) ? error : null;
}

/**
 * What the caller reads and what the audit keeps. An internal failure and a provider's are logged and told in general
 * words. A tool with better words for a provider's failure throws them with that failure as the `cause`.
 */
function describeMcpFailure(
  subject: string,
  error: unknown,
  unknownReason = String(error),
): Readonly<{ answer: string; reason: string }> {
  const providerFailure = providerFailureOf(error);
  if (providerFailure) {
    console.error(`MCP ${subject} failed at a provider:`, loggableProviderFailure(providerFailure));
    const answer =
      providerFailure === error
        ? "An outside provider couldn't complete this request. Try again later."
        : (error as Error).message;
    return { answer, reason: "provider-error" };
  }
  if (isInternalFailure(error)) {
    console.error(`MCP ${subject} failed:`, loggableFailure(error));
    return { answer: internalErrorResponse().error.message, reason: "internal-error" };
  }

  const reason = error instanceof Error ? error.message : unknownReason;
  return { answer: reason, reason };
}

function enforceMcpAgentGrantRateLimit(
  limiter: AgentGrantRateLimiter | undefined,
  operation: string,
  actor: ResolvedActor | null,
) {
  const grantId = agentGrantIdFromActor(actor);
  if (!limiter || !grantId) {
    return null;
  }

  const decision = limiter.check({
    grantId,
    accountId: actor?.accountId ?? null,
    actorId: actor?.userId ?? null,
    operation,
  });
  return decision.allowed ? null : decision.reason;
}

async function readResource(
  request: Request,
  requestActor: ResolvedActor | null,
  protocol: McpRequestProtocolContext,
  params: McpResourceReadParams,
  options: Required<Pick<CreateMcpRoutesOptions, "services" | "resourceHandlers">> &
    Pick<CreateMcpRoutesOptions, "audit"> &
    Readonly<{
      widgetHtml: ReadonlyMap<string, string>;
      operatorAuthority: RequestOperatorAuthority;
      onScopeChallenge?: (scopes: readonly AgentOAuthScope[]) => void;
    }>,
) {
  if (typeof params.uri !== "string") {
    return jsonRpcError(null, -32602, "Resource URI is required.");
  }

  const resourceMatch =
    flattenMcpResources(options.services)
      .map((candidate) => matchResourceUri(candidate, params.uri as string))
      .find((candidate) => candidate !== null) ?? null;

  if (!resourceMatch) {
    return jsonRpcError(null, -32602, `Unknown MCP resource '${params.uri}'.`);
  }

  const { resource, variables } = resourceMatch;
  const html = isWidgetResource(resource) ? options.widgetHtml.get(resource.uriTemplate) : undefined;
  if (isWidgetResource(resource) && !html) {
    return jsonRpcError(null, -32002, `${resource.title} resource not found.`);
  }
  const pseudoTool: McpToolDescriptor = {
    name: `resources/read:${resource.uriTemplate}`,
    title: resource.title,
    description: resource.description,
    serviceId: resource.serviceId,
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["uri"],
      properties: {
        uri: {
          type: "string",
          description: "Resource URI to read.",
        },
      },
    },
    permissionBoundary: resource.permissionBoundary,
    guardrails: {
      confirmation: {
        required: false,
      },
      idempotencyKey: "not-applicable",
      idempotencyAuthority: "platform",
      dryRunSupported: false,
      notes: [],
    },
    audit: {
      eventName: `mcp.${resource.serviceId}.resources.read`,
      targetType: resource.title,
      sensitiveInputFields: [],
    },
    expectedUsage: resource.expectedUsage,
  };
  const admission = await admitMcpCapability(pseudoTool, requestActor, options.operatorAuthority);
  if (!admission.allowed) {
    await audit(options.audit, {
      outcome: "denied",
      method: "resources/read",
      resourceUri: params.uri,
      ...mcpAuditActor(requestActor),
      auditEventName: pseudoTool.audit.eventName,
      targetType: pseudoTool.audit.targetType,
      reason: admission.reason,
    });
    return jsonRpcError(null, -32001, MCP_OPERATOR_CAPABILITY_UNAVAILABLE);
  }
  const actor = admission.actor;
  const authorization = authorizeMcpToolInvocation(pseudoTool, toMcpActor(actor));

  if (!authorization.allowed) {
    await audit(options.audit, {
      outcome: "denied",
      method: "resources/read",
      resourceUri: params.uri,
      ...mcpAuditActor(actor),
      auditEventName: pseudoTool.audit.eventName,
      targetType: pseudoTool.audit.targetType,
      reason: authorization.reason,
    });
    if (authorization.missingScopes && authorization.missingScopes.length > 0) {
      options.onScopeChallenge?.(authorization.missingScopes);
      return jsonRpcError(null, -32001, authorization.reason, { missingScopes: authorization.missingScopes });
    }

    return jsonRpcError(null, -32001, authorization.reason);
  }

  const accountOwnershipReason = validateResourceAccountOwnership(resource, actor, variables);
  if (accountOwnershipReason) {
    await audit(options.audit, {
      outcome: "denied",
      method: "resources/read",
      resourceUri: params.uri,
      ...mcpAuditActor(actor),
      auditEventName: pseudoTool.audit.eventName,
      targetType: pseudoTool.audit.targetType,
      reason: accountOwnershipReason,
    });

    return jsonRpcError(null, -32001, accountOwnershipReason);
  }

  const handler = options.resourceHandlers[resource.uriTemplate];
  if (!html && !handler) {
    const reason = `No runtime handler is registered for MCP resource '${resource.uriTemplate}'.`;
    await audit(options.audit, {
      outcome: "denied",
      method: "resources/read",
      resourceUri: params.uri,
      ...mcpAuditActor(actor),
      auditEventName: pseudoTool.audit.eventName,
      targetType: pseudoTool.audit.targetType,
      reason,
    });

    return jsonRpcError(null, -32004, reason, {
      resource: toResourceListItem(resource),
    });
  }

  try {
    const content = html
      ? mcpWidgetResourceContent(request, params.uri, html, resource.description)
      : {
          uri: params.uri,
          mimeType: "application/json",
          text: JSON.stringify(await handler({ actor, resource, uri: params.uri, request, protocol })),
        };
    await audit(options.audit, {
      outcome: "allowed",
      method: "resources/read",
      resourceUri: params.uri,
      ...mcpAuditActor(actor),
      auditEventName: pseudoTool.audit.eventName,
      targetType: pseudoTool.audit.targetType,
    });

    return jsonRpcResult(null, {
      contents: [content],
    });
  } catch (error) {
    const { answer, reason } = describeMcpFailure(`resource ${resource.uriTemplate}`, error);
    await audit(options.audit, {
      outcome: "failed",
      method: "resources/read",
      resourceUri: params.uri,
      ...mcpAuditActor(actor),
      auditEventName: pseudoTool.audit.eventName,
      targetType: pseudoTool.audit.targetType,
      reason,
    });

    return jsonRpcError(null, -32000, answer);
  }
}

export function createMcpRoutes(options: CreateMcpRoutesOptions = {}) {
  const app = new Hono<McpRuntimeEnv>();
  const widgetHtml = new Map(
    [...widgetResourceUris].flatMap((uri) => {
      const html = options.widgetResources?.(uri);
      return html ? [[uri, html] as const] : [];
    }),
  );
  const catalog: readonly McpServiceDescriptor[] = options.services ?? mcpServiceCatalog;
  const services: readonly McpServiceDescriptor[] = catalog.map((service) => ({
    ...service,
    resources: service.resources.map((resource) =>
      widgetHtml.has(resource.uriTemplate) ? { ...resource, availability: "available" as const } : resource,
    ),
  }));
  const toolHandlers = options.toolHandlers ?? {};
  const resourceHandlers = options.resourceHandlers ?? {};
  const extensionCapabilities = options.extensionCapabilities ?? {};
  const idempotencyStore = resolveMcpIdempotencyStore(options);

  const servicesVisibleTo = (actor: ResolvedActor | null) =>
    mcpServicesVisibleToActor(services, actor, createRequestOperatorAuthority(options.operatorAuthority, actor));

  app.use("*", createMcpHttpOriginPolicyMiddleware(options.originPolicy));

  app.get("/services", async (c) => {
    const visibleServices = await servicesVisibleTo(c.get("actor") ?? null);

    return c.json({
      services: visibleServices,
    });
  });

  app.get("/tools", async (c) => {
    const visibleServices = await servicesVisibleTo(c.get("actor") ?? null);

    return c.json({
      tools: flattenAvailableMcpTools(visibleServices).map(toToolListItem),
    });
  });

  app.get("/resources", async (c) => {
    const visibleServices = await servicesVisibleTo(c.get("actor") ?? null);

    return c.json({
      resources: flattenAvailableMcpResources(visibleServices).map(toResourceListItem),
    });
  });

  app.post("/", async (c) => {
    const body = (await c.req.json().catch(() => null)) as JsonRpcRequest | readonly unknown[] | null;
    if (Array.isArray(body)) {
      return c.json(jsonRpcError(null, -32600, "JSON-RPC batch requests are not supported."), 400);
    }
    if (!body || typeof body !== "object") {
      return c.json(jsonRpcError(null, -32700, "Invalid JSON-RPC request."), 400);
    }

    const request = body as JsonRpcRequest;
    const actor = c.get("actor") ?? null;
    const protocolResolution = resolveMcpRequestProtocol(c.req.raw, request, NATIVE_MCP_PROTOCOL_POLICY);
    if (!protocolResolution.ok) {
      return c.json(nativeMcpProtocolError(request.id, protocolResolution.failure), 400);
    }

    const routingResolution = validateMcpRoutingHeaders(
      c.req.raw,
      request,
      protocolResolution.protocol,
      NATIVE_MCP_PROTOCOL_POLICY,
    );
    if (!routingResolution.ok) {
      return c.json(nativeMcpProtocolError(request.id, routingResolution.failure), 400);
    }

    const protocol = protocolResolution.protocol;
    const operatorAuthority = createRequestOperatorAuthority(options.operatorAuthority, actor);

    switch (request.method) {
      case "server/discover": {
        return c.json(jsonRpcResult(request.id, mcpServerDiscovery(extensionCapabilities)));
      }
      case "initialize": {
        if (protocol.stateless || paramsRecord(request.params).protocolVersion === MCP_STATELESS_PROTOCOL_VERSION) {
          return c.json(
            jsonRpcError(
              request.id,
              -32601,
              `initialize is not supported for MCP protocol version ${MCP_STATELESS_PROTOCOL_VERSION}. Use server/discover and per-request metadata.`,
            ),
          );
        }

        const negotiatedProtocolVersion =
          readMcpHeaderValue(c.req.raw, MCP_PROTOCOL_VERSION_HEADER) &&
          protocol.protocolVersion !== MCP_STATELESS_PROTOCOL_VERSION
            ? protocol.protocolVersion
            : negotiateMcpProtocolVersion(request.params);

        return c.json(
          jsonRpcResult(request.id, {
            protocolVersion: negotiatedProtocolVersion,
            serverInfo: mcpServerInfo(),
            capabilities: mcpServerCapabilities(extensionCapabilities),
          }),
        );
      }
      case "tools/list": {
        const visibleServices = await mcpServicesVisibleToActor(services, actor, operatorAuthority);

        return c.json(
          jsonRpcResult(request.id, {
            tools: flattenAvailableMcpTools(visibleServices).map(toToolListItem),
          }),
        );
      }
      case "resources/list": {
        const visibleServices = await mcpServicesVisibleToActor(services, actor, operatorAuthority);

        return c.json(
          jsonRpcResult(request.id, {
            resources: flattenAvailableMcpResources(visibleServices).map(toResourceListItem),
          }),
        );
      }
      case "tools/call": {
        const params = (request.params ?? {}) as McpToolCallParams;
        if (protectedToolRequiresAuthentication(actor, params, services)) {
          c.header("WWW-Authenticate", mcpProtectedResourceChallenge(c.req.raw));
          return c.json(mcpProtectedInvocationAuthenticationRequiredResponse(request.id), 401);
        }

        let scopeChallenge: readonly AgentOAuthScope[] = [];
        const result = await callTool(c.req.raw, actor, protocol, params, {
          services,
          toolHandlers,
          audit: options.audit,
          idempotencyStore,
          toolCallLimiter: options.toolCallLimiter,
          agentGrantRateLimiter: options.agentGrantRateLimiter,
          operatorAuthority,
          onScopeChallenge: (scopes) => {
            scopeChallenge = scopes;
          },
        });
        if (scopeChallenge.length > 0) {
          c.header("WWW-Authenticate", mcpProtectedResourceChallenge(c.req.raw, scopeChallenge));
          return c.json({ ...result, id: request.id ?? null }, 401);
        }
        return c.json({ ...result, id: request.id ?? null });
      }
      case "resources/read": {
        const params = (request.params ?? {}) as McpResourceReadParams;
        if (protectedResourceRequiresAuthentication(actor, params, services)) {
          c.header("WWW-Authenticate", mcpProtectedResourceChallenge(c.req.raw));
          return c.json(mcpProtectedInvocationAuthenticationRequiredResponse(request.id), 401);
        }

        let scopeChallenge: readonly AgentOAuthScope[] = [];
        const result = await readResource(c.req.raw, actor, protocol, params, {
          services,
          resourceHandlers,
          widgetHtml,
          audit: options.audit,
          operatorAuthority,
          onScopeChallenge: (scopes) => {
            scopeChallenge = scopes;
          },
        });
        if (scopeChallenge.length > 0) {
          c.header("WWW-Authenticate", mcpProtectedResourceChallenge(c.req.raw, scopeChallenge));
          return c.json({ ...result, id: request.id ?? null }, 401);
        }
        return c.json({ ...result, id: request.id ?? null });
      }
      default:
        return c.json(jsonRpcError(request.id, -32601, `Unsupported MCP method '${request.method}'.`));
    }
  });

  return app;
}
