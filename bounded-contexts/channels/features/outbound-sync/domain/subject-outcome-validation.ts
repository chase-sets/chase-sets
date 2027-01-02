import type { ClaimedSubjectOutcome } from "./contracts";
import { assertClaimedOperationOutcome } from "./validation";
import { assertClaimedLiveExportOutcome, isClaimedLiveExportOutcome } from "./live-export-codec";
import {
  assertClaimedWriteBackOutcome,
  isClaimedTrackingWriteBackOutcome,
  isClaimedShipWithoutTrackingOutcome,
} from "./tracking-writeback-codec";

export function assertClaimedSubjectOutcome(value: unknown): asserts value is ClaimedSubjectOutcome {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && isClaimedLiveExportOutcome(value)) {
    assertClaimedLiveExportOutcome(value);
    return;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (isClaimedTrackingWriteBackOutcome(value) || isClaimedShipWithoutTrackingOutcome(value))
  ) {
    assertClaimedWriteBackOutcome(value);
    return;
  }
  assertClaimedOperationOutcome(value);
}
