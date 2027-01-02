import { createHash } from "node:crypto";
import type { OutboundOperationPayload } from "../domain/contracts";
import type { LiveExportPayload } from "../domain/live-export-codec";
import type { WriteBackPayload } from "../domain/tracking-writeback-codec";
import { canonicalJson } from "../domain/validation";

export function payloadDigest(payload: OutboundOperationPayload | LiveExportPayload | WriteBackPayload): string {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}
