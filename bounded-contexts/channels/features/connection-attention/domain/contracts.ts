import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type {
  ChannelHealthQuery,
  ChannelHealthReasonGeneration,
  ChannelHealthState,
} from "../../connection-health/domain/contracts";
import type { ManualAttentionContribution } from "../../manual-sync/read-model/attention-query";
import type { liveExportUnknownReasons } from "../../outbound-sync/domain/live-export-codec";
import type { OrderPullUnknownReason } from "../../outbound-sync/domain/order-pull-codec";
import type { ChannelOrderAttentionPage } from "./order-contribution";

export const channelAttentionResolutions = [
  "handled-on-channel",
  "reconnected",
  "reselected-setup",
  "recovered-automatically",
  "inventory-adjusted-separately",
  "no-action-required",
] as const;
export type ChannelAttentionResolution = (typeof channelAttentionResolutions)[number];
export type ChannelAttentionResolve = Readonly<{
  connection: ChannelHealthQuery;
  reasonCode: ChannelHealthReasonGeneration["reasonCode"];
  generation: number;
  resolutionReason: ChannelAttentionResolution;
}>;
export type ChannelAttentionFact = Readonly<{
  schemaVersion: "ChannelAttentionOpened/v1" | "ChannelAttentionResolved/v1";
  connection: ChannelHealthQuery;
  reasonCode: ChannelHealthReasonGeneration["reasonCode"];
  generation: number;
  resolutionReason: ChannelAttentionResolution | null;
  openedAt: string;
  resolvedAt: string | null;
}>;
export const connectorAttentionKinds = ["live-export", "order-pull", "staged-import-batch"] as const;
export type ConnectorAttentionKind = (typeof connectorAttentionKinds)[number];
/** The newest terminal work of one kind whose outcome is unknown; Chase Sets never retries it. */
export type ConnectorUnknownOutcome = Readonly<
  { idSuffix: string; at: string } & (
    | { kind: "live-export"; reason: (typeof liveExportUnknownReasons)[number] }
    | { kind: "order-pull"; reason: OrderPullUnknownReason }
    | { kind: "staged-import-batch"; reason: "application-unknown" }
  )
>;
/** `queued` is a complete count; `inFlightSince` is the earliest start of work the connector holds now. */
export type ConnectorKindActivity = Readonly<{
  lastSucceededAt: string | null;
  queued: number;
  inFlightSince: string | null;
}>;
export type ConnectorAttentionContribution = Readonly<{
  signInNeeded: boolean;
  unknownOutcomes: readonly ConnectorUnknownOutcome[];
  activity: Readonly<Record<ConnectorAttentionKind, ConnectorKindActivity>>;
}>;
export type ChannelConnectionAttention = Readonly<{
  connectionId: string;
  healthState: ChannelHealthState;
  health: readonly ChannelHealthReasonGeneration[];
  manual: ManualAttentionContribution | null;
  orders?: ChannelOrderAttentionPage;
  /** `observedAt` marks differences that need attention on their own, without an open health reason. */
  drift?: Readonly<{ affectedListingCount: number; hasMore: 0 | 1; observedAt?: string }>;
  /** The read always sets it; `null` when the connection has no connector work of any kind. */
  connector?: ConnectorAttentionContribution | null;
}>;
export type ConnectionAttentionServices = Readonly<{
  listOpenAttention: (
    input: Readonly<{ accountId: string; connectionId?: string; orderCursor?: string }>,
  ) => Promise<readonly ChannelConnectionAttention[]>;
  resolveAttention: (
    input: ChannelAttentionResolve,
    context: EventStoreContext,
  ) => Promise<Readonly<{ outcome: "resolved" | "inert" | "stale" }>>;
}>;
export class ChannelAttentionError extends Error {
  constructor(readonly code: "invalid-attention-contract" | "connection-not-found") {
    super(code);
    this.name = "ChannelAttentionError";
  }
}
