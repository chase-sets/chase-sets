import { extensionProfileKey, type TrustedStorageArea } from "./extension-credential-custody";
import { parseExtensionProfile } from "./extension-records";
import { TCGPLAYER_CONNECTOR_EXTENSION_ID } from "./identity";
import { createTcgplayerScheduler, type TcgplayerSchedulerRequest } from "./tcgplayer-scheduler";
import { stagedImportQualifiedReadPath } from "./staged-import-dispatch";
import { stagedImportProviderOrigin } from "./tcgplayer-staged-import-qualification";
import { stagedExportShape } from "./tcgplayer-staged-import-readback-verdict";

const attempted = "connector-staged-export-measurement-v1";

/** Only the standalone worker calls this, under an exclusive Web Lock. No receipt or replay. */
export async function measureStagedExportOnce(ports: {
  runtimeId: string;
  storage: Pick<TrustedStorageArea, "get" | "set" | "setAccessLevel">;
  indexedDB: IDBFactory;
  request: TcgplayerSchedulerRequest;
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}) {
  try {
    if (ports.runtimeId !== TCGPLAYER_CONNECTOR_EXTENSION_ID) return null;
    const { storage } = ports;
    await storage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    const local = await storage.get([extensionProfileKey, attempted]);
    if (Object.hasOwn(local, attempted)) return null;
    const profile = parseExtensionProfile(local[extensionProfileKey]);
    if (profile.state !== "paired-idle" || !profile.connectionId) return null;
    const current = async () => {
      const latest = parseExtensionProfile((await storage.get([extensionProfileKey]))[extensionProfileKey]);
      return (
        latest.state === profile.state &&
        latest.connectionId === profile.connectionId &&
        latest.revision === profile.revision
      );
    };
    const signal = AbortSignal.timeout(90_000);
    const budget = createTcgplayerScheduler(ports);
    await budget.activate(profile.connectionId);
    if (!(await budget.ready(profile.connectionId, ["publication"]))) return null;
    // Consume before admission, even if the response never arrives or the worker stops.
    await storage.set({ [attempted]: true });
    const url = stagedImportProviderOrigin() + stagedImportQualifiedReadPath;
    const response = await budget.run(profile.connectionId, "readback", "publication", signal, (send) =>
      send(new Request(url, { method: "GET", credentials: "include", redirect: "error", cache: "no-store", signal }), {
        beforeSend: current,
      }),
    );
    if (
      response.url !== url ||
      !/^text\/csv(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
      !(await current())
    ) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const shape = await stagedExportShape(response);
    return !signal.aborted && (await current()) ? shape : null;
  } catch {
    // Do not surface transport details, malformed input or the extension profile.
    return null;
  }
}
