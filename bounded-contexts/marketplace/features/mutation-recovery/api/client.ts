import { createHash } from "node:crypto";
import {
  marketplaceAcceptanceKeySchema,
  marketplaceAttemptIdSchema,
  marketplaceMutationRecoveryResultSchema,
  marketplaceOfferCanonicalRequest,
  marketplaceRecoveryTargetKind,
  type MarketplaceMutationRecoveryResult,
} from "../domain/contracts";
import {
  attachResponseMetadata,
  getMutationResultCommandReceipt,
  encodeCommitReceipt,
} from "@chase-sets/http/responses";
import { hashMarketplaceRequest } from "./attempt";

/** The Offer commands another context sends and has to confirm when the answer is lost. */
export type RecoverableOfferCommand = "offer.submit" | "offer.accept";

class MarketplaceCommandRecoveryError extends Error {
  constructor(
    public readonly phase: "failed-safe" | "ambiguous",
    public readonly cause?: unknown,
  ) {
    super(
      phase === "failed-safe"
        ? "The command was not sent."
        : "The result could not be confirmed. Do not submit this action again.",
    );
    this.name = "MarketplaceCommandRecoveryError";
  }
}

export async function recoverMarketplaceCommand<T>(input: {
  attemptId: string;
  mutationKind: RecoverableOfferCommand;
  target: string;
  request: Record<string, unknown>;
  send: () => Promise<T>;
  lookup: (requestHash: string) => Promise<unknown>;
  isCommandResponse: (error: unknown) => boolean;
  onRecovered?: (observed: unknown) => void;
}): Promise<T | { id: string; version: number }> {
  const parser = input.mutationKind === "offer.accept" ? marketplaceAcceptanceKeySchema : marketplaceAttemptIdSchema;
  if (!parser.safeParse(input.attemptId).success) throw new MarketplaceCommandRecoveryError("failed-safe");
  const requestHash = hashMarketplaceRequest(marketplaceOfferCanonicalRequest(input.mutationKind, input.request));
  try {
    return await input.send();
  } catch (error) {
    if (input.isCommandResponse(error)) throw error;
    let recovery: MarketplaceMutationRecoveryResult | null = null;
    let observed: unknown;
    try {
      observed = await input.lookup(requestHash);
      recovery = marketplaceMutationRecoveryResultSchema.parse(observed);
    } catch {
      /* One owner lookup only. */
    }
    const fingerprint = recovery
      ? input.mutationKind === "offer.accept"
        ? createHash("sha256").update(input.attemptId).digest("hex")
        : hashMarketplaceRequest([
            recovery.actorBinding.accountId,
            input.mutationKind,
            recovery.target,
            input.attemptId,
          ])
      : null;
    if (
      recovery?.ownerStatus === "committed" &&
      recovery.ownerReceipt &&
      recovery.mutationKind === input.mutationKind &&
      recovery.attemptKeyFingerprint === fingerprint &&
      recovery.target.id === input.target &&
      recovery.target.kind === marketplaceRecoveryTargetKind(input.mutationKind) &&
      recovery.canonicalRequestHash === requestHash
    ) {
      const metadata = getMutationResultCommandReceipt(observed);
      const receipt = metadata
        ? attachResponseMetadata(recovery.ownerReceipt, {
            headers: new Headers({
              "Chase-Sets-Consistency": metadata.mode,
              "Chase-Sets-Commit-Receipt": encodeCommitReceipt(metadata.commitPositions),
              ...(metadata.commitPosition ? { "Chase-Sets-Commit-Position": metadata.commitPosition } : {}),
              "Chase-Sets-Commit-Event-Ids": metadata.commitEventIds.join(","),
            }),
          })
        : recovery.ownerReceipt;
      input.onRecovered?.(observed);
      return receipt;
    }
    throw new MarketplaceCommandRecoveryError("ambiguous", error);
  }
}
