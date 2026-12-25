export { assertConnectorRunSettlement } from "./features/connector-feed/domain/run-settlement";
export type { ConnectorRunSettlement } from "./features/connector-feed/domain/run-settlement";
export type { ConnectorReport } from "./features/connector-feed/domain/transport";
export { composeChannelOrderFulfillmentReference } from "./features/order-fulfillment-observations/domain/fulfillment-reference";
export {
  TCGPLAYER_CONNECTOR_EXTENSION_ID,
  TCGPLAYER_CONNECTOR_EXTENSION_KEY,
  TCGPLAYER_CONNECTOR_REDIRECT_URI,
} from "./features/connector-client/domain/identity";
export {
  composeTcgplayerOrderInbound,
  assertTcgplayerOrderRecord,
  tcgplayerSaleKey,
  tcgplayerOrderLimits,
} from "./features/tcgplayer-orders/domain/contracts";
export { composeTcgplayerOrderObservation } from "./features/tcgplayer-orders/domain/detail";
export type {
  TcgplayerOrderRecord,
  TcgplayerOrderObservation,
  TcgplayerPullSummary,
  TcgplayerSaleLine,
} from "./features/tcgplayer-orders/domain/contracts";
export { createConnectorBackground } from "./features/connector-client/domain/connector-background";
export { buildConnectorManifest } from "./features/connector-client/domain/connector-manifest";
export { createConnectorOperationCoordinator } from "./features/connector-client/domain/operation-coordinator";
export {
  createTcgplayerScheduler,
  tcgplayerLaneDefaults,
} from "./features/connector-client/domain/tcgplayer-scheduler";
export { measureStagedExportOnce } from "./features/connector-client/domain/staged-export-measurement";
export {
  stagedImportMembershipDigest,
  stagedImportQualifiedReadPath,
} from "./features/connector-client/domain/staged-import-dispatch";
export {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  tcgplayerStagedImportGrammarVersion,
} from "./features/connector-client/domain/tcgplayer-staged-import-qualification";
export type {
  TcgplayerStagedImportAcknowledgementValue,
  TcgplayerStagedImportQualification,
} from "./features/connector-client/domain/tcgplayer-staged-import-qualification";
// The qualified acknowledgement check, shared with the founder's one-session qualification probe.
export { acknowledge as acknowledgeTcgplayerStagedImportHop } from "./features/connector-client/domain/tcgplayer-staged-import-executor";
// The seller extension registers the staged-import executor, which builds only on the recorded qualification.
export {
  createTcgplayerStagedImportExecutor,
  tcgplayerStagedImportRunSettlement,
} from "./features/connector-client/domain/tcgplayer-staged-import-executor";
export { createRecordedTcgplayerMoveToLiveStage } from "./features/connector-client/domain/tcgplayer-move-to-live-qualification";
export type {
  StagedImportSend,
  StagedImportPreparation,
} from "./features/connector-client/domain/staged-import-dispatch";
export type { StagedImportCapturePlan } from "./features/connector-client/domain/staged-import-fit";
export type { CoordinatorInput, CoordinatorResult } from "./features/connector-client/domain/operation-coordinator";
export type {
  ConnectorExecutor,
  ConnectorExecutorPorts,
  ExecutorResult,
  OperationUnit,
} from "./features/connector-client/domain/operation-protocol";
export { createTcgplayerLiveExportExecutor } from "./features/connector-client/domain/tcgplayer-live-export-executor";
export { createReadyToShipCanaryExecutor } from "./features/connector-client/domain/ready-to-ship-canary-executor";
export { createTcgplayerTrackingWriteBackExecutor } from "./features/connector-client/domain/tcgplayer-tracking-writeback-executor";
export { createTcgplayerShipWithoutTrackingExecutor } from "./features/connector-client/domain/tcgplayer-ship-without-tracking-executor";
export {
  isLiveExportAuthorityRequest,
  tcgplayerLiveExportAuthority,
  type TcgplayerLiveExportAuthority,
} from "./features/connector-client/domain/live-export-authority";
// The Move to Live qualification record and its Live read, shared with the founder's qualification probe.
export {
  decodeTcgplayerMoveToLiveQualification,
  tcgplayerMoveToLiveAcknowledgementMaxBytes,
  tcgplayerMoveToLiveAdmittedFormKeys,
  tcgplayerMoveToLiveAuthority,
  tcgplayerMoveToLiveGrammarVersion,
  tcgplayerMoveToLiveVisibilityCeilingMs,
} from "./features/connector-client/domain/tcgplayer-move-to-live-qualification";
export type { TcgplayerMoveToLiveQualification } from "./features/connector-client/domain/tcgplayer-move-to-live-qualification";
export {
  parseTcgplayerLiveMoveRead,
  tcgplayerLiveMoveMaxMembers,
  tcgplayerLiveMoveReadbackCeilings,
} from "./features/connector-client/domain/tcgplayer-live-move-readback-verdict";
// The executors' JSON reading, so the probe refuses the acknowledgements they refuse.
export { parseStrictJson } from "./features/connector-client/domain/strict-json";
export { createConnectorRetentionStore } from "./features/connector-client/domain/connector-retention-store";
export {
  decodeTcgplayerStagedImportFieldClassification,
  tcgplayerStagedImportCandidateClassification,
} from "./features/connector-client/domain/tcgplayer-staged-import-classification";
export type {
  TcgplayerStagedImportFieldClass,
  TcgplayerStagedImportField,
  TcgplayerStagedImportFieldClassification,
} from "./features/connector-client/domain/tcgplayer-staged-import-classification";
export { buildTcgplayerStagedImportEnvelope } from "./features/connector-client/domain/tcgplayer-staged-import-envelope";
export type {
  TcgplayerStagedImportContinuation,
  TcgplayerStagedImportEnvelope,
} from "./features/connector-client/domain/tcgplayer-staged-import-envelope";
export { createTcgplayerStagedImportReleaseGate } from "./features/connector-client/domain/tcgplayer-staged-import-release-gate";
export type {
  TcgplayerStagedImportPhase,
  TcgplayerStagedImportReleaseRequest,
} from "./features/connector-client/domain/tcgplayer-staged-import-release-gate";
export {
  decodeTcgplayerStagedImportReadback,
  parseTcgplayerStagedImportReadback,
  preflightTcgplayerStagedImport,
  deriveTcgplayerStagedImportReadbackVerdict,
  tcgplayerStagedImportReadbackLimits,
} from "./features/connector-client/domain/tcgplayer-staged-import-readback-verdict";
export type {
  TcgplayerStagedImportReadbackRow,
  TcgplayerStagedImportReadback,
  TcgplayerStagedImportReadbackAuthority,
  TcgplayerStagedImportReadbackMember,
  TcgplayerStagedImportReadbackVerdict,
  TcgplayerStagedImportPreflight,
} from "./features/connector-client/domain/tcgplayer-staged-import-readback-verdict";
export type {
  ConnectorStatus,
  ConnectorCommand,
  ConnectorBackgroundPorts,
  ConnectorPairingFailure,
} from "./features/connector-client/domain/connector-background-contract";
export type { ConnectorFailureKind } from "./features/connector-client/domain/connector-failure";
export {
  composeChannelOrderFulfillmentInbound,
  translateOrderShippingType,
  translateOrderStatus,
  type ChannelOrderFulfillmentObservation,
} from "./features/order-fulfillment-observations/domain/contracts";
