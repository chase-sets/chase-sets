import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import {
  ensureMcpActorAccount,
  readMcpStringArgument,
  type McpResourceHandler,
  type McpToolHandler,
} from "@chase-sets/platform-runtime/mcp";
import { accountLedgerEntry } from "../read-model/queries";
import { readPrepaidAttention } from "./prepaid-attention";
import type { WalletServices } from "./runtime";

export type SettlementWalletMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
  resourceHandlers: Readonly<Record<string, McpResourceHandler>>;
}>;

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readMcpStringArgument(args, key);
  if (!value) {
    throw new Error(`${key} is required.`);
  }

  return value;
}

function readOptionalPositiveInteger(args: Readonly<Record<string, unknown>>, key: string, fallback: number) {
  const raw = args[key];
  if (raw === null || raw === undefined || raw === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer.`);
  }

  return value;
}

function readOptionalNonNegativeInteger(args: Readonly<Record<string, unknown>>, key: string, fallback: number) {
  const raw = args[key];
  if (raw === null || raw === undefined || raw === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${key} must be a non-negative integer.`);
  }

  return value;
}

function requirePermission(actor: Readonly<{ permissions: readonly string[] }>, permission: string) {
  if (!actor.permissions.includes(permission)) {
    throw new Error(`Missing required permission: ${permission}.`);
  }
}

type Operator = Parameters<typeof createActorEventStoreContext>[0];

/** A platform operator who may reconcile, with no account scope: the tools below work across accounts. */
function requireReconcilingOperator(actor: Operator | null): Operator {
  if (!actor || !actor.permissions.includes("payouts.reconcile")) {
    throw new Error("Missing required permission: payouts.reconcile.");
  }
  return actor;
}

/** The reason an operator gives for an action, bounded as the API route bounds it. */
function readOperatorReason(args: Readonly<Record<string, unknown>>) {
  const reason = readRequiredString(args, "reason").trim();
  if (!reason || reason.length > 500) {
    throw new Error("reason is required and must be at most 500 characters.");
  }
  return reason;
}

function walletUriParts(uri: string): Readonly<{ accountId: string }> | null {
  const match = /^chase-sets:\/\/settlement\/([^/]+)\/wallet$/.exec(uri);
  if (!match) {
    return null;
  }

  return {
    accountId: decodeURIComponent(match[1] ?? ""),
  };
}

export function createSettlementWalletMcpHandlers(services: WalletServices): SettlementWalletMcpHandlers {
  const getWallet: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = ensureMcpActorAccount(actor, readRequiredString(args, "accountId"));
    requirePermission(scopedActor, "payouts.view");
    const wallet = await services.getWallet(scopedActor.accountId);

    return {
      accountId: scopedActor.accountId,
      wallet,
    };
  };

  const listLedgerEntries: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = ensureMcpActorAccount(actor, readRequiredString(args, "accountId"));
    requirePermission(scopedActor, "payouts.view");
    const result = await services.listWalletEntries({
      accountId: scopedActor.accountId,
      limit: readOptionalPositiveInteger(args, "limit", 50),
      offset: readOptionalNonNegativeInteger(args, "offset", 0),
    });

    return {
      accountId: scopedActor.accountId,
      items: result.items.map(accountLedgerEntry),
      total: result.total,
      count: result.items.length,
    };
  };

  // The three operator tools below call the same services, under the same permission, as the
  // routes GET /wallet/prepaid/attention and POST /wallet/prepaid/kept-facts/:eventId/set-aside
  // and /return, and answer with the same body.
  const listPrepaidAttention: McpToolHandler = async ({ actor, arguments: args }) => {
    requireReconcilingOperator(actor);
    return readPrepaidAttention(services, {
      limit: readOptionalPositiveInteger(args, "limit", 50),
      offset: readOptionalNonNegativeInteger(args, "offset", 0),
      heldOffset: readOptionalNonNegativeInteger(args, "heldOffset", 0),
      failingOffset: readOptionalNonNegativeInteger(args, "failingOffset", 0),
      actionsOffset: readOptionalNonNegativeInteger(args, "actionsOffset", 0),
    });
  };

  const setAsideKeptFundingFact: McpToolHandler = async ({ actor, arguments: args }) => {
    const operator = requireReconcilingOperator(actor);
    return services.setAsideKeptFundingFact(
      readRequiredString(args, "eventId"),
      { reason: readOperatorReason(args) },
      createActorEventStoreContext(operator),
    );
  };

  const returnKeptFundingFacts: McpToolHandler = async ({ actor, arguments: args }) => {
    const operator = requireReconcilingOperator(actor);
    return services.returnKeptFundingFacts(
      readRequiredString(args, "eventId"),
      { reason: readOperatorReason(args) },
      createActorEventStoreContext(operator),
    );
  };

  const readWalletResource: McpResourceHandler = async ({ actor, uri }) => {
    const parts = walletUriParts(uri);
    if (!parts) {
      throw new Error("Unsupported settlement wallet resource URI.");
    }

    const scopedActor = ensureMcpActorAccount(actor, parts.accountId);
    requirePermission(scopedActor, "payouts.view");
    return services.getWallet(scopedActor.accountId);
  };

  return {
    toolHandlers: {
      "settlement.get-wallet": getWallet,
      "settlement.list-ledger-entries": listLedgerEntries,
      "settlement.list-prepaid-attention": listPrepaidAttention,
      "settlement.set-aside-kept-funding-fact": setAsideKeptFundingFact,
      "settlement.return-kept-funding-facts": returnKeptFundingFacts,
    },
    resourceHandlers: {
      "chase-sets://settlement/{accountId}/wallet": readWalletResource,
    },
  };
}
