import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore, EventStoreError } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createNoopNotificationOutbox, type NotificationOutbox } from "@chase-sets/outbound-messaging";
import {
  assert,
  normalizeEmail,
  PublicPresenceDomainError,
  roundDownWaitlistCounterForDisplay,
  stableWaitlistSignupId,
  type WaitlistSource,
} from "../domain/common";
import {
  generateWaitlistAnswersKey,
  generateWaitlistSignupId,
  holdsAnswersKey,
  WAITLIST_ADDRESS_RESERVED,
  waitlistAddressStreamId,
  type WaitlistAddressReservation,
} from "../domain/signup-address";
import {
  isWaitlistEmailLinkKey,
  WAITLIST_EMAILS_RESUMED,
  WAITLIST_EMAILS_STOPPED,
  waitlistEmailsStreamId,
} from "../domain/email-choice";
import { waitlistEmailPolicy } from "../domain/email-policy";
import {
  decideWaitlistSignup,
  evolveWaitlistSignup,
  initialWaitlistSignupState,
  type WaitlistSignupCommand,
  type WaitlistSignupEvent,
  type WaitlistSignupState,
} from "../domain/domain";
import {
  evaluateWaveOneAdmissionBar,
  WAVE_ONE_ADMISSION_BAR,
  type WaveOneAdmissionBarStatus,
} from "../read-model/campaign-admission-bar-policy";
import { findWaitlistEmailChoice, storeWaitlistEmailChoice } from "../read-model/email-choices";
import { buildWaitlistProjectionHandlers } from "../read-model/projection";
import {
  getCampaignChannelAttribution,
  getCampaignQualityMetrics,
  getWaitlistMetrics,
  getWaitlistReferralSummary,
  getWaitlistSignupCount,
  listWaitlistSignups,
  listWaveAdmissionCandidates,
} from "../read-model/queries";
import { betaWavePolicy } from "../domain/wave-policy";
import { selectWaveCohort } from "../read-model/wave-cohort-policy";
import type {
  CampaignChannelAttributionRow,
  CampaignQualityMetrics,
  WaitlistCounter,
  WaitlistReferralSummary,
} from "./contracts";
import {
  PUBLIC_PRESENCE_WAITLIST_TRANSACTIONAL_EMAIL_PROJECTION,
  buildWaitlistTransactionalEmailProjectionHandlers,
} from "../integrations/transactional-email/transactional-email-projector";
import { waitlistUnsubscribeLink } from "../integrations/transactional-email/transactional-email-intents";
import {
  buildReferralLink,
  createReferralLinkProvisioningReceipt,
  generatePublicReferralCode,
  generateReferralLinkProvisioningId,
  jcsStringify,
  normalizeReferralLinkProvisioningRequest,
  publicReferralCodeDigest,
  publicReferralCodeReservationStreamId,
  sha256Hex,
  type CreatorUtmTuple,
  type ReferralLinkProvisioningReceipt,
  type SecureRandomBytes,
} from "../domain/public-referral-code";

const SIGNUP_STREAM_PREFIX = "public-presence.waitlist-signup-";

/** Bounded retries for the two optimistic-concurrency write paths below. */
const REFERRAL_WRITE_ATTEMPT_LIMIT = 8;

type WaitlistRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  notificationOutbox?: NotificationOutbox;
  policies: PolicyRuntime;
  now?: () => Date;
  randomBytes?: SecureRandomBytes;
}>;

export type WaitlistServices = Readonly<{
  commandHandler: CommandHandler<WaitlistSignupCommand, WaitlistSignupState, WaitlistSignupEvent>;
  /**
   * One signup per address. The first time answers with the key that changes its
   * answers; an address that joins again gets no key and keeps what it said,
   * except that leaving product updates unticked turns them off.
   */
  submitWaitlistSignup: (
    params: Readonly<{
      email: string;
      role: string;
      interests: readonly string[];
      marketingConsent?: boolean;
      referredBySignupId?: string | null;
      games?: readonly string[];
      hasStoreLink?: boolean;
      storeUrl?: string | null;
      inventorySize?: string | null;
      source: WaitlistSource;
    }>,
    context: EventStoreContext,
  ) => Promise<{ signupId: string; version: number; answersKey: string | null }>;
  /**
   * The single protected join of one issued Public Referral Code with one
   * validated creator UTM tuple. Idempotent per (signup, tuple, link): a repeat
   * returns the original frozen receipt and appends nothing.
   */
  provisionReferralLink: (
    params: Readonly<{ signupId: string; tuple: CreatorUtmTuple }>,
    context: EventStoreContext,
  ) => Promise<ReferralLinkProvisioningReceipt>;
  /**
   * Progressive welcome-page cohort-quality save. Only fields present on
   * `params` are updated (individual saves, never a submit-wall); the domain
   * merges them into the signup's existing cohort-quality record. Refused
   * without the key the signup was answered with.
   */
  provideWaitlistCohortQuality: (
    params: Readonly<{
      signupId: string;
      answersKey: string | null;
      games?: readonly string[];
      inventorySize?: string | null;
      hasStoreLink?: boolean;
      storeUrl?: string | null;
    }>,
    context: EventStoreContext,
  ) => Promise<{ signupId: string; version: number }>;
  /**
   * Stops or resumes news and invitations for the address an unsubscribe link belongs to. It is done when this
   * returns: waiting emails are ended and no later one is queued. A key nobody has changes nothing and is not
   * told apart, and asking twice is asking once. Emails ended before do not come back when it resumes.
   */
  setWaitlistEmails: (
    params: Readonly<{ linkKey: string; wanted: boolean }>,
    context: EventStoreContext,
  ) => Promise<void>;
  listWaitlistSignups: (params: Parameters<typeof listWaitlistSignups>[1]) => ReturnType<typeof listWaitlistSignups>;
  getWaitlistMetrics: () => ReturnType<typeof getWaitlistMetrics>;
  /** Null when no signup with this id was ever recorded. */
  getWaitlistReferralSummary: (signupId: string) => Promise<WaitlistReferralSummary | null>;
  getWaitlistCounter: () => Promise<WaitlistCounter>;
  getCampaignQualityMetrics: () => Promise<CampaignQualityMetrics>;
  getCampaignChannelAttribution: () => Promise<readonly CampaignChannelAttributionRow[]>;
  getWaveOneAdmissionBarStatus: () => Promise<WaveOneAdmissionBarStatus>;
  admitWave: (
    params: Readonly<{
      waveNumber: 1 | 2 | 3;
      checkoutFailureRatePercent?: number;
      projectionsNearRealTime?: boolean;
      supportWithinSoloOperatorCapacity?: boolean;
    }>,
    context: EventStoreContext,
  ) => Promise<{
    waveNumber: 1 | 2 | 3;
    configuredInviteCount: number;
    admittedCount: number;
    rolloutExposurePercent: number;
    policyDocumentId: string | null;
  }>;
  projectors: readonly ProjectionHandlerSet[];
}>;

const WAITLIST_COUNTER_CACHE_TTL_MS = 60_000;

export function createWaitlistRuntime(deps: WaitlistRuntimeDeps): WaitlistServices {
  const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();
  let counterCache: { readAt: number; counter: WaitlistCounter } | null = null;
  const now = deps.now ?? (() => new Date());
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<WaitlistSignupEvent>(),
    initialState: () => initialWaitlistSignupState,
    evolve: evolveWaitlistSignup,
    decide: decideWaitlistSignup,
    commitSourceContextName: "public-presence",
  });

  async function readAddressReservation(email: string): Promise<WaitlistAddressReservation | null> {
    const [event] = await deps.eventStore.readStream({ streamId: waitlistAddressStreamId(email), limit: 1 });
    return event ? (event.payload as WaitlistAddressReservation) : null;
  }

  /**
   * The signup an address has, or the id a new one gets. An address without a
   * reservation may have an earlier signup under the id derived from it, unless
   * another address has that id.
   */
  async function findSignup(email: string) {
    const reservation = await readAddressReservation(email);
    const signupId = reservation?.signupId ?? stableWaitlistSignupId(email);
    const loaded = await repository.load(`${SIGNUP_STREAM_PREFIX}${signupId}`);
    if (reservation === null && loaded.state.signupId !== null && loaded.state.email !== email) {
      const freshId = generateWaitlistSignupId();
      return { signupId: freshId, loaded: await repository.load(`${SIGNUP_STREAM_PREFIX}${freshId}`) };
    }
    return { signupId, loaded };
  }

  return {
    commandHandler,
    async submitWaitlistSignup(params, context) {
      // Refuse before any write when the optional atomic multi-stream member is
      // absent: a first-time signup and its uniqueness reservation must commit
      // together or not at all.
      const appendToStreams = deps.eventStore.appendToStreams;
      if (!appendToStreams) {
        throw new Error("Recording a Waitlist Signup requires EventStore.appendToStreams.");
      }
      const recordedAt = now().toISOString();
      const email = normalizeEmail(params.email);
      const answers = {
        email,
        role: params.role,
        interests: params.interests,
        marketingConsentAcceptedAt: params.marketingConsent ? recordedAt : null,
        referredBySignupId: params.referredBySignupId ?? null,
        games: params.games,
        hasStoreLink: params.hasStoreLink,
        storeUrl: params.storeUrl,
        inventorySize: params.inventorySize,
        source: params.source,
        recordedAt,
      };

      for (let attempt = 0; attempt < REFERRAL_WRITE_ATTEMPT_LIMIT; attempt += 1) {
        // Authoritative aggregate state, never a projection read, decides
        // whether this is a first write that owes entropy or a repeat that must
        // not mint a second code.
        const { signupId, loaded } = await findSignup(email);
        const streamId = `${SIGNUP_STREAM_PREFIX}${signupId}`;
        if (loaded.state.signupId !== null) {
          if (params.marketingConsent || loaded.state.marketingConsentAcceptedAt === null) {
            return { signupId, version: loaded.version, answersKey: null };
          }
          const command = { type: "WithdrawWaitlistMarketingConsent", withdrawnAt: recordedAt } as const;
          const result = await commandHandler({ streamId, command, context });
          return { signupId, version: result.version, answersKey: null };
        }

        const recorded = decideWaitlistSignup(loaded.state, { type: "RecordWaitlistSignup", signupId, ...answers });
        const answersKey = generateWaitlistAnswersKey();
        const publicReferralCode = generatePublicReferralCode(deps.randomBytes);
        const codeDigest = publicReferralCodeDigest(publicReferralCode);
        try {
          const results = await appendToStreams([
            {
              streamId: waitlistAddressStreamId(email),
              wakeSourceContextName: "public-presence",
              expectedVersion: "no_stream",
              context,
              events: [
                {
                  eventType: WAITLIST_ADDRESS_RESERVED,
                  payload: { signupId, answersKeyDigest: sha256Hex(answersKey), reservedAt: recordedAt },
                },
              ],
            },
            {
              streamId: publicReferralCodeReservationStreamId(publicReferralCode),
              wakeSourceContextName: "public-presence",
              expectedVersion: "no_stream",
              context,
              events: [
                {
                  eventType: "public-presence.waitlist-referral-code.reserved",
                  payload: { codeDigest, reservedAt: recordedAt },
                },
              ],
            },
            {
              streamId,
              wakeSourceContextName: "public-presence",
              expectedVersion: loaded.version,
              context,
              events: [
                ...recorded.map((event) => ({ eventType: event.type, payload: event.data })),
                {
                  eventType: "public-presence.waitlist-referral-code.issued",
                  payload: { signupId, publicReferralCode, issuedAt: recordedAt },
                },
              ],
            },
          ]);
          // The atomic append has committed. This path bypasses the command
          // handler, so it owes the read-after-write commit recording itself,
          // for every event the append result reports and for no other.
          recordCommittedEvents(
            results.flatMap((result) => result.storedEvents),
            "public-presence",
          );
          const signupEvents = results.find((result) => result.streamId === streamId)?.storedEvents ?? [];
          return { signupId, version: signupEvents.at(-1)?.streamVersion ?? loaded.version, answersKey };
        } catch (error) {
          // A losing attempt committed nothing, so it recorded nothing: the
          // retry re-reads authoritative state and mints fresh entropy.
          if (isConcurrencyConflict(error)) continue;
          throw error;
        }
      }
      throw new Error("Waitlist Signup recording could not settle concurrent Public Referral Code issuance.");
    },
    async provisionReferralLink(params, context) {
      const request = normalizeReferralLinkProvisioningRequest(params);
      const streamId = `public-presence.waitlist-signup-${request.signupId}`;
      const tupleSha256 = sha256Hex(jcsStringify(request.tuple));
      for (let attempt = 0; attempt < REFERRAL_WRITE_ATTEMPT_LIMIT; attempt += 1) {
        const loaded = await repository.load(streamId);
        if (loaded.state.signupId !== request.signupId || !loaded.state.publicReferralCode) {
          throw new Error("Waitlist Signup does not have an issued Public Referral Code.");
        }
        const referralLink = buildReferralLink(loaded.state.publicReferralCode, request.tuple);
        const referralLinkSha256 = sha256Hex(referralLink);
        const existing = loaded.state.referralLinkProvisionings.find(
          (entry) => entry.tupleSha256 === tupleSha256 && entry.referralLinkSha256 === referralLinkSha256,
        );
        if (existing) {
          // Replay branch: appends nothing, therefore records nothing, and
          // reconstructs the original frozen receipt from rehydrated state.
          return createReferralLinkProvisioningReceipt({
            provisioningId: existing.provisioningId,
            publicReferralCode: loaded.state.publicReferralCode,
            tuple: request.tuple,
            referralLink,
            issuedAt: existing.issuedAt,
          });
        }

        const issuedAt = now().toISOString();
        const provisioningId = generateReferralLinkProvisioningId(deps.randomBytes);
        try {
          const storedEvents = await repository.append({
            streamId,
            wakeSourceContextName: "public-presence",
            expectedVersion: loaded.version,
            context,
            events: [
              {
                type: "public-presence.waitlist-referral-link.provisioned",
                data: {
                  signupId: request.signupId,
                  provisioningId,
                  tupleSha256,
                  referralLinkSha256,
                  performedByUserId: context.audit.performedByUserId,
                  issuedAt,
                },
              },
            ],
          });
          // Same bypass as the first-time signup append: the repository append
          // does not record, so this write path records its own committed
          // events before the receipt is constructed.
          recordCommittedEvents(storedEvents, "public-presence");
          return createReferralLinkProvisioningReceipt({
            provisioningId,
            publicReferralCode: loaded.state.publicReferralCode,
            tuple: request.tuple,
            referralLink,
            issuedAt,
          });
        } catch (error) {
          if (isConcurrencyConflict(error)) continue;
          throw error;
        }
      }
      throw new Error("Referral Link provisioning could not settle concurrent history.");
    },
    async provideWaitlistCohortQuality(params, context) {
      const streamId = `${SIGNUP_STREAM_PREFIX}${params.signupId}`;
      const { state } = await repository.load(streamId);
      const reservation = state.email === null ? null : await readAddressReservation(state.email);
      assert(
        holdsAnswersKey(reservation, params.signupId, params.answersKey),
        "These answers could not be matched to your signup.",
      );
      const result = await commandHandler({
        streamId,
        command: {
          type: "ProvideWaitlistCohortQuality",
          games: params.games,
          inventorySize: params.inventorySize,
          hasStoreLink: params.hasStoreLink,
          storeUrl: params.storeUrl,
          providedAt: new Date().toISOString(),
        },
        context,
      });

      return { signupId: params.signupId, version: result.version };
    },
    async setWaitlistEmails({ linkKey, wanted }, context) {
      if (!isWaitlistEmailLinkKey(linkKey)) return;
      for (let attempt = 0; attempt < REFERRAL_WRITE_ATTEMPT_LIMIT; attempt += 1) {
        const choice = await findWaitlistEmailChoice(deps.db, linkKey);
        if (!choice) return;
        const streamId = waitlistEmailsStreamId(choice.email);
        // The row can be behind its stream when an earlier request ended between the two writes.
        const later = await readCompleteStream(deps.eventStore, { streamId, fromVersion: choice.version + 1 });
        const last = later.at(-1);
        let version = last?.streamVersion ?? choice.version;
        const stopped = last ? last.eventType === WAITLIST_EMAILS_STOPPED : choice.stopped;
        const at = now().toISOString();
        if (stopped === wanted) {
          try {
            // Not recorded as a commit to wait for: no projection follows this stream, and a header that only a
            // known key gets would tell it apart.
            await deps.eventStore.appendToStream({
              streamId,
              wakeSourceContextName: "public-presence",
              expectedVersion: version,
              context,
              events: [
                wanted
                  ? { eventType: WAITLIST_EMAILS_RESUMED, payload: { resumedAt: at } }
                  : { eventType: WAITLIST_EMAILS_STOPPED, payload: { stoppedAt: at } },
              ],
            });
          } catch (error) {
            if (isConcurrencyConflict(error)) continue;
            throw error;
          }
          version += 1;
        }
        await storeWaitlistEmailChoice(deps.db, {
          linkKey,
          unsubscribeLink: waitlistUnsubscribeLink(linkKey),
          wanted,
          version,
          at,
        });
        return;
      }
      throw new Error("A waitlist email choice could not settle beside others.");
    },
    listWaitlistSignups: (params) => listWaitlistSignups(deps.db, params),
    async getWaitlistMetrics() {
      const resolved = await deps.policies.resolvePolicy(betaWavePolicy, { at: now().toISOString() });
      return getWaitlistMetrics(deps.db, resolved.value.waves);
    },
    async getWaitlistReferralSummary(signupId) {
      const summary = await getWaitlistReferralSummary(deps.db, signupId);
      if (summary.queuePosition !== null) {
        return summary;
      }
      // The projection can lag a signup that has just been recorded, so only the
      // signup's own stream can say that it does not exist.
      const { state } = await repository.load(`public-presence.waitlist-signup-${signupId}`);
      return state.signupId === null ? null : summary;
    },
    getCampaignQualityMetrics: () => getCampaignQualityMetrics(deps.db),
    getCampaignChannelAttribution: () => getCampaignChannelAttribution(deps.db),
    async getWaveOneAdmissionBarStatus() {
      const quality = await getCampaignQualityMetrics(deps.db);
      return evaluateWaveOneAdmissionBar({
        totalSignups: quality.totalSignups,
        qualifiedSellerCount: quality.qualifiedSellerCount,
        qualifiedSellersByGame: quality.qualifiedSellersByGame,
      });
    },
    async admitWave(params, context) {
      const admittedAt = now().toISOString();
      const resolved = await deps.policies.resolvePolicy(betaWavePolicy, { at: admittedAt });
      const wave = resolved.value.waves.find((candidate) => candidate.waveNumber === params.waveNumber);
      if (!wave) {
        throw new PublicPresenceDomainError(`Wave ${params.waveNumber} is not configured.`);
      }
      if (Date.parse(admittedAt) < Date.parse(wave.opensAt)) {
        throw new PublicPresenceDomainError(`Wave ${params.waveNumber} cannot open before ${wave.opensAt}.`);
      }
      const quality = await getCampaignQualityMetrics(deps.db);
      const operationsGates = resolved.value.operationsGates;
      if (params.waveNumber === 1) {
        if (!evaluateWaveOneAdmissionBar(quality).admitted) {
          throw new PublicPresenceDomainError("Wave 1 admission bar has not passed.");
        }
      } else if (
        !Number.isFinite(params.checkoutFailureRatePercent) ||
        Number(params.checkoutFailureRatePercent) >= operationsGates.maxCheckoutFailureRatePercent ||
        (operationsGates.requireNearRealTimeProjections && params.projectionsNearRealTime !== true) ||
        (operationsGates.requireSupportWithinSoloOperatorCapacity && params.supportWithinSoloOperatorCapacity !== true)
      ) {
        throw new PublicPresenceDomainError("Between-wave operations gates have not passed.");
      }
      // An invitation is not sent without the address, and a signup is admitted only once.
      const emails = await deps.policies.resolvePolicy(waitlistEmailPolicy, { at: admittedAt });
      if (emails.value.postalAddress === "") {
        throw new PublicPresenceDomainError("Set the postal address of waitlist emails before inviting a wave.");
      }

      const selected = selectWaveCohort(
        await listWaveAdmissionCandidates(deps.db, params.waveNumber),
        params.waveNumber,
        wave.inviteCount,
        WAVE_ONE_ADMISSION_BAR.minQualifiedSellersPerGame,
      );
      let admittedCount = 0;
      for (const candidate of selected) {
        const invitationId = `wvi_${params.waveNumber}_${candidate.signupId.slice("wls_".length)}`;
        const result = await commandHandler({
          streamId: `public-presence.waitlist-signup-${candidate.signupId}`,
          command: { type: "AdmitWaitlistSignup", waveNumber: params.waveNumber, invitationId, admittedAt },
          context,
        });
        if (result.state.admission?.invitationId === invitationId) {
          admittedCount += 1;
        }
      }
      return {
        waveNumber: params.waveNumber,
        configuredInviteCount: wave.inviteCount,
        admittedCount,
        rolloutExposurePercent: wave.rolloutExposurePercent,
        policyDocumentId: resolved.documentId,
      };
    },
    async getWaitlistCounter() {
      // The counter renders on every landing view and is bucketed to 25s for display,
      // so a briefly stale value is invisible; the TTL keeps this public unauthenticated
      // endpoint from running COUNT(*) once per request.
      const readAt = Date.now();
      if (!counterCache || readAt - counterCache.readAt >= WAITLIST_COUNTER_CACHE_TTL_MS) {
        const signupCount = await getWaitlistSignupCount(deps.db);
        counterCache = { readAt, counter: { displayCount: roundDownWaitlistCounterForDisplay(signupCount) } };
      }
      return counterCache.counter;
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "public-presence-waitlist-projection",
        handlers: buildWaitlistProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: PUBLIC_PRESENCE_WAITLIST_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildWaitlistTransactionalEmailProjectionHandlers(
          deps.db,
          notificationOutbox,
          PUBLIC_PRESENCE_WAITLIST_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),
    ],
  };
}

function isConcurrencyConflict(error: unknown): error is EventStoreError {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as EventStoreError).code === "concurrency_conflict",
  );
}
