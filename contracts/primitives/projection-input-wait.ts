/**
 * The grace period for a projection input whose owning read model may still catch up.
 * A dependency wait holds the subscription, so later events for every seller wait
 * behind it too; the normal delay is seconds and the maximum is this window.
 */
export const projectionInputWaitMs = 15 * 60 * 1000;

export function isProjectionInputWithinWaitWindow(recordedAt: string, now = Date.now()): boolean {
  const recordedAtMs = Date.parse(recordedAt);
  return Number.isFinite(recordedAtMs) && now - recordedAtMs <= projectionInputWaitMs;
}
