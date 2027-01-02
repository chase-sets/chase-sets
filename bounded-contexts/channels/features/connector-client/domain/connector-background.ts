import {
  acceptsConnectorSender,
  parseConnectorCommand,
  type ConnectorBackgroundPorts,
  type ConnectorCommand,
  type ConnectorPairingFailure,
  type ConnectorStatus,
} from "./connector-background-contract";
import {
  createExtensionCredentialCustody,
  extensionProfileKey,
  extensionCredentialKey,
  type ExtensionFence,
} from "./extension-credential-custody";
import {
  boundCredential,
  closedRecord,
  credentialState,
  parseExtensionProfile,
  type ExtensionCredential,
  type ExtensionProfile,
  type ExtensionProfileState,
} from "./extension-records";
import {
  authorizationFlowFailure,
  createPairingSession,
  lastFailureSessionKey,
  pairingCode,
  pairingRefusal,
  pairingSessionKey,
  parsePairingSession,
  pollWindow,
  refreshWaitSessionKey,
  workRefusedSessionKey,
} from "./connector-pairing";
import { createExternalPairing } from "./connector-external-pairing";
import {
  parseKeptFailure,
  standingFailure,
  type ConnectorEvent,
  type ConnectorFailure,
  type KeptConnectorFailure,
} from "./connector-failure";
import { TCGPLAYER_CONNECTOR_EXTENSION_ID, TCGPLAYER_CONNECTOR_REDIRECT_URI } from "./identity";
import type { CoordinatorResult } from "./operation-coordinator";

const workAlarm = "connector-work";
const refreshAlarm = "connector-token-refresh";
const refreshLeadMs = 60_000;
/** The first and the longest wait before a token refresh that got no answer is asked for again. */
const refreshRetrySeconds = { first: 30, longest: 300 };
/** The answers of Chase Sets that end an access. Anything else, such as a server that is busy or restarting, may pass. */
const refreshRefusals: readonly unknown[] = [
  "invalid-request",
  "invalid-credential",
  "authorization-refused",
  "connection-not-found",
];
// The feed rechecks the actual policy at reservation time, including later claims in a batch.
const defaultClaimLeaseMs = 1_800_000;
const claimMarginMs = 30_000;
/** Between an answered TCGplayer read and asking the platform for the next one. */
const readTurnPauseMs = 1_000;
const retryAlarm = "connector-revocation-retry";
const retentionAlarm = "connector-retention-deadline";
const pairingStates = ["unpaired", "re-pair-required", "revoked"];
// A failed Pair leaves the profile unpaired, or awaiting cleanup when a deletion failed.
const failureStates = [...pairingStates, "cleanup-pending"];

/** A Pair attempt that ended for a reason the seller can act on. */
class PairingFailed extends Error {
  constructor(readonly reason: ConnectorPairingFailure) {
    super(reason);
  }
}
type PairingStart =
  | Readonly<{ fence: ExtensionFence; session: Awaited<ReturnType<typeof createPairingSession>> }>
  | Readonly<{ failure: ConnectorPairingFailure }>;

export function createConnectorBackground(ports: ConnectorBackgroundPorts) {
  const origin = new URL(ports.transport.platformOrigin);
  const extensionId = ports.transport.extensionId ?? TCGPLAYER_CONNECTOR_EXTENSION_ID;
  const redirectUri = ports.transport.redirectUri ?? TCGPLAYER_CONNECTOR_REDIRECT_URI;
  if (
    origin.origin !== ports.transport.platformOrigin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))) ||
    ports.runtime.id !== extensionId
  )
    throw new Error("connector-configuration-refused");
  const wait = ports.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const custody = createExtensionCredentialCustody({ local: ports.storage, session: ports.session });
  let tail: Promise<unknown> = Promise.resolve();
  let trusted = false;
  let clamped = false;
  let stagedHold: Pick<ConnectorStatus, "connectionId" | "stagedHold"> | undefined;
  let historyPromptFor: string | null | undefined;
  // In memory only: why the last Pair did not finish, shown until the next Pair starts.
  let pairingFailure: ConnectorPairingFailure | null = null;
  // The connection whose pairing the platform last refused a claim or report, kept in the session so
  // a restarted worker still says so. Undefined until it is read from there.
  let workRefused: string | null | undefined;
  // Why the last piece of work was not finished, kept in the session the same way.
  let lastFailure: KeptConnectorFailure | null | undefined;
  let retrySeconds = 30;
  let retentionDeadline: number | null = null;
  let revoking = false;
  let rotating: ReturnType<typeof rotate> | undefined;
  let coordinating: Promise<unknown> | undefined;
  // Set when the last run's answer says more work may be ready before the next wake.
  let nextTurnMs: number | null = null;
  let readingOn = false;
  let rawUpgradeRequired = false;
  // In memory only: a new pairing gets a new number, so the coordinator starts it with nothing seller-local.
  let pairing = 0;
  const starts = new Map<"boot" | "update", Promise<ConnectorStatus>>();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  }
  async function read(): Promise<ExtensionProfile | null> {
    if (!trusted) {
      await ports.storage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      await ports.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      trusted = true;
    }
    if (rawUpgradeRequired || (await ports.sweep.inspect?.()) === "upgrade-required") {
      rawUpgradeRequired = true;
      return null;
    }
    const rows = await ports.storage.get([extensionProfileKey, extensionCredentialKey]);
    const retained = Object.values(rows).filter((value) => value != null);
    if (retained.some((value) => typeof value !== "object" || !("schemaVersion" in value) || value.schemaVersion !== 1))
      return null;
    if (!retained.length) return empty("unpaired");
    try {
      const profile = parseExtensionProfile(rows[extensionProfileKey]);
      if (profile.state === "upgrade-required") return null;
      if (credentialState(profile.state)) boundCredential(profile, rows[extensionCredentialKey]);
      else if (rows[extensionCredentialKey] != null) return empty("re-pair-required");
      return profile;
    } catch {
      return empty("re-pair-required");
    }
  }
  function empty(state: ExtensionProfileState): ExtensionProfile {
    return {
      schemaVersion: 1,
      revision: 0,
      state,
      connectionId: null,
      servedPollWindowSeconds: null,
      pauseReason: null,
    };
  }
  async function refusedConnection(): Promise<string | null> {
    if (workRefused !== undefined) return workRefused;
    try {
      const value = (await ports.session.get([workRefusedSessionKey]))[workRefusedSessionKey];
      workRefused = typeof value === "string" ? value : null;
      return workRefused;
    } catch {
      // Unreadable is unknown: the status reads as paired and the next claim's answer records it again.
      return null;
    }
  }
  /** Records the connection the platform refuses work for, or null once it accepts a claim or the pairing ends. */
  async function recordWorkRefused(connectionId: string | null) {
    // A marker that could not be read is unknown, not clear, so it is written rather than assumed.
    await refusedConnection();
    if (workRefused === connectionId) return;
    workRefused = connectionId;
    try {
      if (connectionId === null) await ports.session.remove([workRefusedSessionKey]);
      else await ports.session.set({ [workRefusedSessionKey]: connectionId });
    } catch {
      // The marker only words the status. A lost write is recorded again by the next claim's answer.
    }
  }
  async function keptFailure(): Promise<KeptConnectorFailure | null> {
    if (lastFailure !== undefined) return lastFailure;
    try {
      lastFailure = parseKeptFailure((await ports.session.get([lastFailureSessionKey]))[lastFailureSessionKey]);
      return lastFailure;
    } catch {
      return null;
    }
  }
  /** Keeps the last failure's kind and time, or nothing once a success or the end of the pairing ends it. */
  async function recordFailure(failure: KeptConnectorFailure | null) {
    const kept = await keptFailure();
    // Undefined means unreadable, not clear, so it is written rather than assumed.
    if (lastFailure !== undefined && kept === failure) return;
    lastFailure = failure;
    try {
      if (failure === null) await ports.session.remove([lastFailureSessionKey]);
      else await ports.session.set({ [lastFailureSessionKey]: failure });
    } catch {
      // It only words the status, so a lost write never fails the run. This worker still says it.
    }
  }
  async function recordEvents(connectionId: string, events: readonly ConnectorEvent[]) {
    const at = new Date(ports.clock.now()).toISOString();
    await recordFailure(standingFailure(await keptFailure(), events, connectionId, at));
  }
  function dto(profile: ExtensionProfile | null, refused = false, failure?: ConnectorFailure): ConnectorStatus {
    return {
      state: profile?.state ?? "upgrade-required",
      connectionId: profile?.connectionId ?? null,
      pauseReason: profile?.pauseReason ?? null,
      pollWindowSeconds: profile?.servedPollWindowSeconds ?? null,
      pollWindowClamped: clamped && !!profile && credentialState(profile.state),
      ...(profile?.state === "paired-idle" && stagedHold?.connectionId === profile.connectionId ? stagedHold : {}),
      ...(profile?.state === "paired-idle" && historyPromptFor !== undefined
        ? { needsHistoryAccess: profile.connectionId === historyPromptFor }
        : {}),
      ...(pairingFailure && profile && failureStates.includes(profile.state) ? { pairingFailure } : {}),
      ...(refused ? { workRefused: true as const } : {}),
      ...(failure ? { lastFailure: failure } : {}),
    };
  }
  async function status() {
    const profile = await read();
    const refused =
      profile?.state === "paired-idle" &&
      profile.connectionId !== null &&
      (await refusedConnection()) === profile.connectionId;
    const kept = profile?.state === "paired-idle" ? await keptFailure() : null;
    const failure = kept && kept.connectionId === profile?.connectionId ? { kind: kept.kind, at: kept.at } : undefined;
    return dto(profile, refused, failure);
  }
  async function display() {
    const value = await status();
    await ports.action.setBadge(value);
    await ports.action.setTitle(value);
    return value;
  }
  async function current(fence: ExtensionFence) {
    const profile = await read();
    return profile &&
      profile.revision === fence.revision &&
      profile.state === fence.state &&
      profile.connectionId === fence.connectionId
      ? profile
      : null;
  }
  async function advance(
    profile: ExtensionProfile,
    state: ExtensionProfileState,
    pauseReason: ExtensionProfile["pauseReason"] = null,
  ) {
    const reason = profile.pauseReason === "protocol-violation" ? "protocol-violation" : pauseReason;
    const destination = state === "paired-idle" && reason === "protocol-violation" ? "paused" : state;
    return custody.advance(
      profile,
      credentialState(destination)
        ? { ...profile, state: destination, pauseReason: reason }
        : { ...empty(destination), pauseReason: reason === "protocol-violation" ? reason : null },
    );
  }
  async function scheduleRefresh(credential: ExtensionCredential) {
    const when = Math.max(ports.clock.now(), Date.parse(credential.accessExpiresAt) - refreshLeadMs);
    if ((await ports.alarms.get(refreshAlarm))?.scheduledTime !== when)
      await ports.alarms.create(refreshAlarm, { when });
  }
  /** The wait before the next try of a refresh without an answer. Lost with the browser session, which asks at once. */
  async function refreshWait(): Promise<{ until: number; seconds: number } | null> {
    try {
      const value = (await ports.session.get([refreshWaitSessionKey]))[refreshWaitSessionKey];
      const { until, seconds } = closedRecord(value, ["until", "seconds"]);
      if (typeof until !== "number" || typeof seconds !== "number") return null;
      // A clock that was set back must not hold the next try for longer than the wait itself.
      return until <= ports.clock.now() + seconds * 1000 ? { until, seconds } : null;
    } catch {
      return null;
    }
  }
  async function endRefreshWait() {
    try {
      await ports.session.remove([refreshWaitSessionKey]);
    } catch {
      // A wait that stays only delays the first retry of a later refresh, by minutes at most.
    }
  }
  /** Asks again later, and says so. Work waits meanwhile: the old access ends if Auth did give a new one. */
  async function retryRefreshLater(profile: ExtensionProfile) {
    const last = (await refreshWait())?.seconds;
    const seconds = last ? Math.min(refreshRetrySeconds.longest, last * 2) : refreshRetrySeconds.first;
    const until = ports.clock.now() + seconds * 1000;
    try {
      await ports.session.set({ [refreshWaitSessionKey]: { until, seconds } });
    } catch {
      // The alarm below still asks again, after the first wait each time.
    }
    if (profile.state === "paired-idle") await ports.alarms.create(refreshAlarm, { when: until });
    if (profile.connectionId !== null) await recordEvents(profile.connectionId, ["chase-sets-unavailable"]);
    await display();
  }
  async function stopWork() {
    await ports.alarms.clear(workAlarm);
    await ports.alarms.clear(refreshAlarm);
  }
  async function work(
    profile: Pick<ExtensionProfile, "servedPollWindowSeconds" | "connectionId">,
    missingOnly = false,
  ) {
    const { credential } = await custody.capture(profile.connectionId);
    if (credential?.refreshPending)
      await ports.alarms.create(refreshAlarm, { when: Math.max(ports.clock.now(), (await refreshWait())?.until ?? 0) });
    else if (credential) await scheduleRefresh(credential);
    if (missingOnly && (await ports.alarms.get(workAlarm))) return;
    await ports.alarms.create(workAlarm, { periodInMinutes: (profile.servedPollWindowSeconds ?? 60) / 60 });
  }
  async function retention(next: number | null, failed: boolean, missingOnly = false) {
    const now = ports.clock.now();
    if (next !== null && (!Number.isFinite(next) || next < 0)) next = now + 30_000;
    if (failed) next = Math.min(next ?? Infinity, now + 30_000);
    if (retentionDeadline !== null && retentionDeadline > now) next = Math.min(next ?? Infinity, retentionDeadline);
    retentionDeadline = next;
    if (next === null) await ports.alarms.clear(retentionAlarm);
    else {
      const present = missingOnly ? await ports.alarms.get(retentionAlarm) : undefined;
      if (present && present.scheduledTime > now && present.scheduledTime <= next) return;
      await ports.alarms.create(retentionAlarm, { when: Math.max(now, next) });
    }
  }
  async function sweep(profile: ExtensionProfile, reason: "boot" | "work" | "unpair" | "retention", deleteAll = false) {
    let result: Awaited<ReturnType<ConnectorBackgroundPorts["sweep"]["run"]>>;
    try {
      result = await ports.sweep.run({ reason, deleteAll });
    } catch {
      result = { ok: false, nextDeadline: null };
    }
    if (result.error === "upgrade-required") {
      rawUpgradeRequired = true;
      return false;
    }
    if (!(await current(profile))) return false;
    if (deleteAll && result.ok) retentionDeadline = null;
    await retention(result.nextDeadline, !result.ok, reason === "boot" && result.ok);
    if (!result.ok) await cleanupFailed(profile);
    else if (profile.state === "paused" && profile.pauseReason === "cleanup-failed") {
      if ((await advance(profile, "paired-idle")) === "committed") await work((await read())!, reason === "boot");
    }
    return result.ok;
  }
  async function cleanupFailed(profile: ExtensionProfile) {
    if (!["paired-idle", "paused"].includes(profile.state)) return;
    // An operator pause remains operator-owned even if cleanup also fails.
    await advance(profile, "paused", profile.pauseReason ?? "cleanup-failed");
    await stopWork();
  }
  async function cleanup(
    profile: ExtensionProfile,
    destination: "unpaired" | "revoked",
    reason: "boot" | "unpair" | "retention",
  ) {
    if (!(await current(profile))) return;
    let deletionFailed = false;
    if (profile.state !== "cleanup-pending") {
      try {
        if ((await advance(profile, "cleanup-pending")) !== "committed") return;
      } catch {
        deletionFailed = true;
      }
      const retained = await read();
      if (!retained) {
        await display();
        return;
      }
      if (retained?.state !== "cleanup-pending") throw new Error("cleanup-unavailable");
      profile = retained;
    }
    await stopWork();
    await ports.alarms.clear(retryAlarm);
    if (deletionFailed) {
      await retention(null, true);
      return;
    }
    try {
      // Custody removes a failed deletion's null tombstone without restoring authority.
      await custody.inspect();
      await ports.session.remove([
        pairingSessionKey,
        workRefusedSessionKey,
        lastFailureSessionKey,
        refreshWaitSessionKey,
      ]);
      workRefused = null;
      lastFailure = null;
    } catch {
      await retention(null, true);
      return;
    }
    if (await sweep(profile, reason, true)) await advance(profile, destination);
  }
  async function revoke(missingOnly = false) {
    if (revoking) return;
    revoking = true;
    try {
      // Startup, retry alarms and explicit unpair must all wait for Auth's replacement token.
      await rotating;
      const captured = await serial(async () => {
        const profile = await read();
        if (!profile || profile.state !== "unpairing") return null;
        await stopWork();
        return custody.capture(profile.connectionId);
      });
      if (!captured?.credential) return;
      let acknowledged = false;
      let unconfirmed = false;
      try {
        const response = await ports.transport.request(
          new Request(`${origin.origin}/channel-connector/oauth/revoke`, {
            method: "POST",
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              "X-Channel-Connection-Id": captured.credential.connectionId,
            },
            body: JSON.stringify({ token: captured.credential.accessToken }),
          }),
        );
        const body: unknown = await response.json();
        acknowledged = response.ok && !!body && typeof body === "object" && "revoked" in body && body.revoked === true;
        if (!response.ok && body && typeof body === "object" && "error" in body) {
          unconfirmed = body.error === "invalid-credential" && captured.credential.refreshPending === true;
          acknowledged = body.error === "revoked" || (body.error === "invalid-credential" && !unconfirmed);
        }
      } catch {
        /* A transport failure retains the credential for fenced revocation only. */
      }
      await serial(async () => {
        const profile = await current(captured.fence);
        if (!profile) return;
        if (unconfirmed) {
          await requirePairing(profile, "revocation-unconfirmed");
        } else if (acknowledged) {
          retrySeconds = 30;
          await cleanup(profile, "unpaired", "unpair");
        } else {
          const present = missingOnly ? await ports.alarms.get(retryAlarm) : undefined;
          if (!present || present.scheduledTime <= ports.clock.now())
            await ports.alarms.create(retryAlarm, { when: ports.clock.now() + retrySeconds * 1000 });
          retrySeconds = Math.min(3600, retrySeconds * 2);
        }
        await display();
      });
    } finally {
      revoking = false;
    }
  }
  /**
   * Before Pair, a profile whose work the platform refuses asks it once more, as a work wake does.
   * When someone on the account pairs again from the connection page, the platform ends the pairing
   * this browser holds, and only its answer to a claim says so. Without asking, the profile stays
   * paired until its next wake and Pair does nothing. A pairing the platform has not ended stays as
   * it is, and a profile whose work is not refused asks nothing. A token refresh that waits for its
   * next try is asked for now, for the same reason.
   */
  async function settleRefused(connectionId?: string) {
    const captured = await serial(async () => {
      const profile = await read();
      if (
        !profile ||
        !["paired-idle", "paused"].includes(profile.state) ||
        profile.connectionId === null ||
        (connectionId !== undefined && profile.connectionId !== connectionId)
      )
        return null;
      const waiting =
        profile.state === "paired-idle" &&
        (await custody.capture(profile.connectionId)).credential?.refreshPending === true;
      if (!waiting && (await refusedConnection()) !== profile.connectionId) return null;
      if (!(await sweep(profile, "work"))) return null;
      if (waiting) await endRefreshWait();
      return profile;
    });
    if (!captured || !ports.transport.coordinate) return;
    try {
      await coordinate("work", captured);
    } catch {
      // Unanswered is unknown: the pairing stays, and Pair does nothing until a wake's answer ends it.
    }
  }
  /** Pair, for the connection the page named when it asked (`connectionId`), or for the popup and the action click. */
  async function pair(connectionId?: string): Promise<ConnectorPairingFailure | null> {
    await settleRefused(connectionId);
    const pending = await serial(async (): Promise<PairingStart | null> => {
      const profile = await read();
      if (!profile || !pairingStates.includes(profile.state)) return null;
      if ((await advance(profile, "pairing-pending")) !== "committed") return null;
      pairingFailure = null;
      await stopWork();
      const fence = (await custody.capture(null)).fence;
      try {
        const session = await createPairingSession(ports.clock.now());
        await ports.session.set({ [pairingSessionKey]: session });
        await display();
        return { fence, session };
      } catch {
        const pending = await current(fence);
        if (!pending) {
          await display();
          return null;
        }
        pairingFailure = "unavailable";
        await cleanup(pending, "unpaired", "unpair");
        await display();
        return { failure: "unavailable" };
      }
    });
    if (!pending) return null;
    if ("failure" in pending) return pending.failure;
    try {
      const query = new URLSearchParams({
        response_type: "code",
        client_id: ports.transport.clientId,
        redirect_uri: redirectUri,
        code_challenge: pending.session.challenge,
        code_challenge_method: "S256",
        state: pending.session.state,
      });
      let callback: string;
      try {
        callback = await ports.identity.launchWebAuthFlow({
          url: `${origin.origin}/channel-connector/oauth/authorize?${query}`,
          interactive: true,
        });
      } catch (error) {
        throw new PairingFailed(authorizationFlowFailure(error));
      }
      const input = await serial(async () => {
        if (!(await current(pending.fence))) return null;
        const session = parsePairingSession((await ports.session.get([pairingSessionKey]))[pairingSessionKey]);
        if (session.state !== pending.session.state || session.verifier !== pending.session.verifier)
          throw new Error("pairing-refused");
        const refusal = pairingRefusal(callback, session, redirectUri);
        if (refusal) throw new PairingFailed(refusal);
        const code = pairingCode(callback, session, ports.clock.now(), redirectUri);
        await ports.session.remove([pairingSessionKey]);
        return {
          grant_type: "authorization_code",
          client_id: ports.transport.clientId,
          redirect_uri: redirectUri,
          code,
          code_verifier: session.verifier,
        };
      });
      if (!input) return null;
      const started = new Date(ports.clock.now()).toISOString();
      let response: Response;
      try {
        response = await ports.transport.request(
          new Request(`${origin.origin}/channel-connector/oauth/token`, {
            method: "POST",
            redirect: "error",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          }),
        );
      } catch {
        throw new PairingFailed("network");
      }
      if (!response.ok) throw new Error("pairing-refused");
      const tokens: unknown = await response.json();
      await serial(async () => {
        if (!(await current(pending.fence))) return;
        if (ports.clock.now() >= pending.session.expiresAt) throw new Error("pairing-refused");
        const result = await custody.exchange(pending.fence, tokens, {
          issuer: origin.origin,
          clientId: ports.transport.clientId,
          now: started,
          servedPollWindowSeconds: pollWindow().seconds,
        });
        if (result !== "committed") throw new Error("pairing-refused");
        pairing += 1;
        clamped = false;
        // A new pairing starts with nothing refused, whatever the last one to this connection was told.
        await recordWorkRefused(null);
        await recordFailure(null);
        await work((await read())!);
        await display();
      });
      return null;
    } catch (error) {
      const reason: ConnectorPairingFailure = error instanceof PairingFailed ? error.reason : "refused";
      return serial(async () => {
        const profile = await current(pending.fence);
        if (!profile) return null;
        pairingFailure = reason;
        await cleanup(profile, "unpaired", "unpair");
        await display();
        return reason;
      });
    }
  }
  async function command(command: ConnectorCommand) {
    if (command.type === "status") return status();
    if (command.type === "start-pairing") {
      await pair();
      return status();
    }
    if (command.type === "unpair") {
      await serial(async () => {
        const profile = await read();
        if (profile && ["paired-idle", "paused"].includes(profile.state)) {
          await sweep(profile, "unpair", true);
          const retained = await read();
          if (retained) await advance(retained, "unpairing");
          if (!rawUpgradeRequired) await stopWork();
        }
      });
      await coordinate("unpair");
    }
    await serial(async () => {
      const profile = await read();
      if (!profile) return;
      if (command.type === "pause" && profile.state === "paired-idle") {
        await advance(profile, "paused", "operator");
        await stopWork();
      } else if (command.type === "resume" && profile.state === "paused") {
        if (profile.pauseReason === "protocol-violation" || profile.pauseReason === "unsupported-operation") return;
        if (!(await sweep(profile, "work"))) return;
        const next = await read();
        if (next?.state === "paused" && (await advance(next, "paired-idle")) === "committed")
          await work((await read())!);
      }
      await display();
    });
    if (command.type === "unpair") await revoke();
    return status();
  }
  function boot(reason: "boot" | "update" = "boot"): Promise<ConnectorStatus> {
    const pending = starts.get(reason);
    if (pending) return pending;
    const start = startWorker(reason);
    starts.set(reason, start);
    void start.then(
      () => starts.delete(reason),
      () => starts.delete(reason),
    );
    return start;
  }
  async function startWorker(reason: "boot" | "update") {
    await serial(async () => {
      const retained = await read();
      if (!retained) {
        await display();
        return;
      }
      if (retained?.state === "cleanup-pending") {
        await cleanup(retained, "unpaired", "boot");
        await display();
        return;
      }
      const inspected = await custody.inspect();
      if (inspected.kind === "upgrade-required") {
        await display();
        return;
      }
      let profile = (await read())!;
      if (!profile) {
        await display();
        return;
      }
      if (reason === "update" && ["protocol-violation", "unsupported-operation"].includes(profile.pauseReason!)) {
        await custody.advance(profile, {
          ...profile,
          state: profile.state === "paused" ? "paired-idle" : profile.state,
          pauseReason: null,
        });
        profile = (await read())!;
      }
      if (profile.state === "pairing-pending") {
        await cleanup(profile, "unpaired", "boot");
        await display();
        return;
      }
      if (profile.state === "cleanup-pending") await cleanup(profile, "unpaired", "boot");
      else {
        if (profile.state !== "paired-idle") await stopWork();
        if (profile.state !== "unpairing") await ports.alarms.clear(retryAlarm);
        await sweep(profile, "boot", profile.state === "unpairing" || !credentialState(profile.state));
      }
      const current = await display();
      if (current.state === "paired-idle")
        await work({ connectionId: current.connectionId, servedPollWindowSeconds: current.pollWindowSeconds }, true);
    });
    await coordinate(reason);
    await revoke(true);
    return status();
  }
  async function alarm({ name }: Readonly<{ name: string }>) {
    if (name === refreshAlarm) {
      await coordinate("deadline");
      return;
    }
    if (name === retryAlarm) {
      await revoke();
      return;
    }
    const captured = await serial(async () => {
      const profile = await read();
      if (!profile || ![workAlarm, retentionAlarm].includes(name)) return null;
      if (name === retentionAlarm) {
        retentionDeadline = null;
        if (profile.state === "cleanup-pending") await cleanup(profile, "unpaired", "retention");
        else await sweep(profile, "retention", profile.state === "unpairing" || !credentialState(profile.state));
        await display();
        return null;
      }
      if (!["paired-idle", "paused"].includes(profile.state) || !(await sweep(profile, "work"))) return null;
      return profile;
    });
    if (!captured || !ports.transport.coordinate) return;
    await coordinate("work", captured);
  }
  async function requirePairing(profile: ExtensionProfile, reason?: "revocation-unconfirmed") {
    const pauseReason = profile.pauseReason === "protocol-violation" ? profile.pauseReason : (reason ?? null);
    if ((await custody.advance(profile, { ...empty("re-pair-required"), pauseReason })) !== "committed") return;
    await stopWork();
    await ports.alarms.clear(retryAlarm);
    await recordWorkRefused(null);
    await recordFailure(null);
    await endRefreshWait();
    await display();
    const next = await read();
    if (next?.state === "re-pair-required") await sweep(next, "unpair", true);
  }
  /**
   * One try of a token refresh. Chase Sets takes a refresh token once, so without an answer nobody here knows
   * whether it was taken. Asking again is safe either way: a token that was taken is refused, which ends the
   * access as a lost answer always did, and one that was not still gives new tokens.
   */
  async function rotate(previous: ExtensionCredential, pending: ExtensionFence) {
    const started = new Date(ports.clock.now()).toISOString();
    let answer: { tokens: unknown } | null = null;
    try {
      const response = await ports.transport.request(
        new Request(`${origin.origin}/channel-connector/oauth/token`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grant_type: "refresh_token",
            client_id: previous.clientId,
            refresh_token: previous.refreshToken,
          }),
        }),
      );
      const body: unknown = await response.json();
      if (response.ok) answer = { tokens: body };
      else if (body && typeof body === "object" && "error" in body && refreshRefusals.includes(body.error))
        answer = { tokens: null };
    } catch {
      // No answer, or none of Chase Sets' own.
    }
    return serial(async () => {
      const profile = await read();
      if (!profile || profile.connectionId !== previous.connectionId || !credentialState(profile.state)) return;
      // Pause and unpair can rebind the pending credential. Never adopt a different rotation.
      const { credential } = await custody.capture(profile.connectionId);
      if (!credential?.refreshPending || credential.refreshToken !== previous.refreshToken) return;
      if (!answer) {
        if (profile.state !== "unpairing") await retryRefreshLater(profile);
        return;
      }
      const result = await custody.refresh(profile, answer.tokens, started);
      if (result === "committed") await endRefreshWait();
      if (result === "refused") {
        if (profile.state !== "unpairing") await requirePairing(profile);
      } else if (result === "committed" && profile.state === "paired-idle") {
        const next = await custody.capture(profile.connectionId);
        if (next.credential) await scheduleRefresh(next.credential);
        if (pending.revision === profile.revision) return next;
      }
    });
  }
  async function readyCredential(reason: "work" | "deadline" | "lease", retained?: ExtensionFence) {
    const prepared = await serial(async () => {
      const profile = retained ? await current(retained) : await read();
      if (!profile || !credentialState(profile.state) || profile.pauseReason === "cleanup-failed" || rotating)
        return null;
      const capture = await custody.capture(profile.connectionId);
      const { credential } = capture;
      if (!credential) return null;
      if (credential.issuer !== origin.origin || credential.clientId !== ports.transport.clientId) {
        await requirePairing(profile);
        return null;
      }
      if (credential.refreshPending) {
        // An earlier try got no answer, or this worker ended before one came. A paused extension asks after it resumes.
        if (profile.state !== "paired-idle") return null;
        if (ports.clock.now() < ((await refreshWait())?.until ?? 0)) return null;
        rotating = rotate(credential, capture.fence).finally(() => {
          rotating = undefined;
        });
        return { pending: rotating };
      }
      if (profile.state !== "paired-idle") return reason === "work" ? { capture } : null;
      const expiresAt = Date.parse(credential.accessExpiresAt);
      const lifetime = expiresAt - Date.parse(credential.rotatedAt);
      const lead =
        reason === "work" && lifetime > defaultClaimLeaseMs + claimMarginMs
          ? defaultClaimLeaseMs + claimMarginMs
          : refreshLeadMs;
      if (reason !== "lease" && expiresAt - ports.clock.now() > lead) {
        if (reason === "deadline") await scheduleRefresh(credential);
        return { capture };
      }
      const pending = await custody.beginRefresh(capture.fence);
      if (!pending) return null;
      rotating = rotate(credential, pending).finally(() => {
        rotating = undefined;
      });
      return { pending: rotating };
    });
    return prepared?.pending ?? prepared?.capture;
  }
  async function coordinate(reason: "boot" | "update" | "work" | "unpair" | "deadline", retained?: ExtensionFence) {
    // Never interpret a live dispatch as an interrupted journal entry. Operator commands
    // already changed the fence; unpair need not wait for an executor to finish.
    while (coordinating) {
      if (reason === "unpair" && !rotating) return;
      if (reason !== "unpair" && rotating) return;
      await coordinating;
    }
    const pending = reason === "deadline" ? readyCredential("deadline") : runCoordinator(reason, retained);
    coordinating = pending;
    try {
      await pending;
    } finally {
      coordinating = undefined;
    }
  }
  /**
   * A first import is thousands of small reads. While they are answered, the next is asked for about
   * a second later instead of at the next wake. Each is a whole run of its own, so a pause, an unpair,
   * a token refresh or new listing work gets its turn in between, and the request budget keeps
   * TCGplayer's pace. A day's order updates go on the same way, each after the pause the platform keeps
   * between two of them. The work alarm starts over after every run and takes up the work again if this
   * worker ends.
   */
  async function readOn() {
    if (readingOn) return;
    readingOn = true;
    try {
      while (nextTurnMs !== null) {
        const pause = nextTurnMs;
        nextTurnMs = null;
        await wait(pause);
        if ((await serial(read))?.state === "paired-idle") await coordinate("work");
      }
    } catch {
      // The next wake asks again.
    } finally {
      readingOn = false;
    }
  }
  async function runCoordinator(
    reason: "boot" | "update" | "work" | "unpair",
    retained?: ExtensionFence,
    retryLease = false,
    events: ConnectorEvent[] = [],
  ): Promise<void> {
    const captured = await readyCredential(retryLease ? "lease" : "work", retained);
    if (!captured?.credential || !ports.transport.coordinate) return;
    let result: CoordinatorResult;
    try {
      result = await ports.transport.coordinate({
        connectionId: captured.credential.connectionId,
        accessToken: captured.credential.accessToken,
        reason,
        pairing,
        authority: async () => {
          const profile = await current(captured.fence);
          if (!profile) return "absent";
          return profile.state === "paired-idle" && reason !== "unpair" ? "paired-idle" : "report-only";
        },
        observe: (event) => {
          events.push(event);
        },
      });
    } catch (error) {
      // Saying so must never replace the error that ended the run.
      await serial(async () => {
        const profile = await current(captured.fence);
        if (profile?.state !== "paired-idle" || profile.connectionId === null) return;
        await recordEvents(profile.connectionId, [...events, "stopped"]);
        await display();
      }).catch(() => {});
      throw error;
    }
    if (
      result.outcome === "ok" &&
      result.requiredLeaseMs !== undefined &&
      !retryLease &&
      Date.parse(captured.credential.accessExpiresAt) - Date.parse(captured.credential.rotatedAt) >
        result.requiredLeaseMs + claimMarginMs
    )
      return runCoordinator(reason, captured.fence, true, events);
    await serial(async () => {
      const profile = await current(captured.fence);
      if (!profile) return;
      // A pause or an unpair during the run changed the fence, so work it interrupted is not a failure.
      if (profile.state === "paired-idle" && profile.connectionId !== null)
        await recordEvents(profile.connectionId, events);
      if (result.needsHistoryAccess !== undefined)
        historyPromptFor = result.needsHistoryAccess ? profile.connectionId : null;
      if (!result.waitingForWindow && (result.stagedHold || result.inventoryClear))
        stagedHold = result.stagedHold
          ? { connectionId: profile.connectionId, stagedHold: result.stagedHold }
          : undefined;
      // A refused claim or report means the platform gives this pairing no work, which the status
      // says until a claim is accepted. Nothing else changes: the credential and the schedule stay.
      if (result.outcome === "authorization-refused" && !result.inboundOnly)
        await recordWorkRefused(profile.connectionId);
      else if (result.inboundOnly || (result.outcome === "ok" && result.pollWindowSeconds !== undefined))
        await recordWorkRefused(null);
      if (result.outcome === "upgrade-required") {
        rawUpgradeRequired = true;
      } else if (result.outcome === "protocol-violation" || result.outcome === "unsupported-operation") {
        await advance(
          profile,
          "paused",
          profile.pauseReason === "protocol-violation" ? "protocol-violation" : result.outcome,
        );
        await stopWork();
      } else if (result.outcome === "revoked" || result.outcome === "invalid-credential") {
        await cleanup(profile, "revoked", "unpair");
      } else if (result.outcome === "cleanup-failed") {
        // A removal that failed inside an executor takes the sweep's pause and its bounded retry, not the next wake.
        await retention(null, true, true);
        await cleanupFailed(profile);
      } else if (result.outcome === "ok" && result.pollWindowSeconds !== undefined) {
        const window = pollWindow(result.pollWindowSeconds);
        if ((await custody.advance(profile, { ...profile, servedPollWindowSeconds: window.seconds })) === "committed") {
          clamped = window.clamped;
          await work((await read())!, reason === "boot" || reason === "update");
        }
      }
      await display();
    });
    const pause = result.readAgain ? readTurnPauseMs : result.resumeAfterMs;
    if (pause !== undefined) {
      nextTurnMs = pause;
      void readOn();
    }
  }
  async function actionClick() {
    const profile = await read();
    if (profile && pairingStates.includes(profile.state)) await pair();
    else if (profile?.state !== "pairing-pending") {
      const opened = profile?.connectionId;
      await ports.action.openPage(`${origin.origin}/account/channels${opened ? `/${encodeURIComponent(opened)}` : ""}`);
      if (!opened) return;
      // The message for an unconfirmed change asks for exactly this, so it has done its work.
      await serial(async () => {
        const shown = await status();
        if (shown.connectionId !== opened || shown.lastFailure?.kind !== "change-not-confirmed") return;
        await recordEvents(opened, ["page-opened"]);
        await display();
      });
    }
  }
  ports.runtime.onInstalled(async (details) => {
    await boot(details.reason === "update" ? "update" : "boot");
  });
  ports.runtime.onStartup(async () => {
    await boot();
  });
  ports.runtime.onMessage(async (message, sender) => {
    const parsed = parseConnectorCommand(message);
    if (!parsed || !acceptsConnectorSender(sender, ports.runtime.id)) return { ok: false, error: "message-refused" };
    return { ok: true, status: await command(parsed) };
  });
  // The connection page's one-click pairing: the same Pair as the action click, asked by that page alone.
  const external = createExternalPairing({ platformOrigin: origin.origin, pair, status, now: ports.clock.now });
  ports.runtime.onMessageExternal?.(external.receive);
  ports.alarms.onAlarm(alarm);
  ports.action.onClicked(actionClick);
  return { boot, status, command };
}
