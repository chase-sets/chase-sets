import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import {
  ensureMcpActorAccount,
  readMcpStringArgument,
  type McpToolHandler,
  type McpToolHandlerInput,
} from "@chase-sets/platform-runtime/mcp";
import { readCommandKey } from "@chase-sets/primitives/command-key";
import { createId, type AccountId } from "@chase-sets/primitives/typed-ids";
import type { PayoutReadinessServices } from "./runtime";

export type SettlementPayoutReadinessMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
}>;

function rejectDryRun(args: Readonly<Record<string, unknown>>) {
  if (args.dryRun === true) {
    throw new Error("dryRun is not supported for settlement payout setup MCP writes yet.");
  }
}

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readMcpStringArgument(args, key);
  if (!value) {
    throw new Error(`${key} is required.`);
  }

  return value;
}

/** Which keys this tool takes. The provider is given a key made from it, never this one. */
function readProviderCommandKey(value: unknown) {
  const { key, error } = readCommandKey(value);
  if (error !== null) throw new Error(error);
  if (!/^[\x20-\x7e]+$/.test(key)) {
    throw new Error("The idempotency key can use only letters without accents, digits, spaces and common punctuation.");
  }
  return key;
}

function requirePermission(actor: Readonly<{ permissions: readonly string[] }>, permission: string) {
  if (!actor.permissions.includes(permission)) {
    throw new Error(`Missing required permission: ${permission}.`);
  }
}

function readHostedUrl(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readRequiredString(args, key);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} must be an absolute HTTPS URL.`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${key} must be an absolute HTTPS URL.`);
  }

  return url.toString();
}

export function createSettlementPayoutReadinessMcpHandlers(
  services: PayoutReadinessServices,
): SettlementPayoutReadinessMcpHandlers {
  const refreshReadiness: McpToolHandler = async ({ actor, arguments: args }) => {
    rejectDryRun(args);
    const scopedActor = ensureMcpActorAccount(actor, readRequiredString(args, "accountId"));
    requirePermission(scopedActor, "payouts.setup");
    const readiness = await services.refreshProviderReadiness(
      {
        accountId: scopedActor.accountId as AccountId,
        contactEmail: readMcpStringArgument(args, "contactEmail"),
        providerReference: readMcpStringArgument(args, "providerReference"),
      },
      createActorEventStoreContext(scopedActor),
    );

    return {
      accountId: scopedActor.accountId,
      id: scopedActor.accountId,
      status: readiness.status,
      readiness,
      resourceUri: `chase-sets://settlement/${encodeURIComponent(scopedActor.accountId)}/wallet`,
    };
  };

  async function onboardingLink({ actor, arguments: args }: McpToolHandlerInput, isRepeat: boolean) {
    rejectDryRun(args);
    const scopedActor = ensureMcpActorAccount(actor, readRequiredString(args, "accountId"));
    requirePermission(scopedActor, "payouts.setup");
    const key = readProviderCommandKey(args.idempotencyKey);
    const result = await services.createHostedPayoutSetupLink(
      {
        accountId: scopedActor.accountId as AccountId,
        // The first call set the contact email. It may have changed since.
        contactEmail: isRepeat ? undefined : readMcpStringArgument(args, "contactEmail"),
        returnUrl: readHostedUrl(args, "returnUrl"),
        refreshUrl: readHostedUrl(args, "refreshUrl"),
        // Under the key of the first call the provider would answer with the link of the first call.
        idempotencyKey: isRepeat ? `${key}:${createId("setup")}` : key,
      },
      createActorEventStoreContext(scopedActor),
    );

    return {
      accountId: scopedActor.accountId,
      id: result.providerReference,
      providerReference: result.providerReference,
      status: result.readiness.status,
      url: result.url,
      expiresAt: result.expiresAt,
      readiness: result.readiness,
    };
  }
  // The page of a link closes within minutes and opens once, so a repeat gets a link of its own.
  const createOnboardingLink: McpToolHandler = Object.assign(
    (input: McpToolHandlerInput) => onboardingLink(input, false),
    { repeat: (input: McpToolHandlerInput) => onboardingLink(input, true) },
  );

  return {
    toolHandlers: {
      "settlement.refresh-readiness": refreshReadiness,
      "settlement.create-payout-onboarding-link": createOnboardingLink,
    },
  };
}
