import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandExecutionResult, CommandHandlerInput } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import { consentActivationGuardAppendInput } from "@chase-sets/platform-policy/consent-activation-authority";
import type { AccountId, ConsentId, UserId } from "@chase-sets/primitives/typed-ids";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { hasPermission } from "../../../support/request-support/permissions";
import type { IdentityRuntimeDeps } from "../../../support/runtime-support";
import { IdentityDomainError } from "../../../support/runtime-support/common";
import {
  assertResolvedMemberProvenance,
  consentBundleDeclarations,
  identityConsentPolicyPublications,
  resolveConsentPolicyMemberWithProvenance,
  type ConsentActivationAuthorityReader,
} from "../domain/consent-bundle";
import type { IdentityConsentPolicyKey } from "../domain/terms-of-service-policy";
import { TERMS_OF_SERVICE_CONSENT_POLICY_KEY } from "../domain/terms-of-service";
import {
  decideAuthorizedConsent,
  evolveConsent,
  initialConsentState,
  type AuthorizedConsentCommand,
  type RecordConsentCommand,
  type WithdrawConsentCommand,
  type ConsentEvent,
  type ConsentState,
} from "../domain/domain";
import {
  assertConsentAuthorizationForContext,
  assertConsentRecordAuthorization,
  ConsentRecordingAuthorizationError,
  type ConsentRecordingAuthorization,
} from "../domain/consent-recording-authorization";
import { getConsent, listConsents, type ConsentListParams } from "../read-model/queries";
import { buildConsentCurrentStateProjectionHandlers, buildConsentProjectionHandlers } from "../read-model/projection";

export type ConsentServices = Readonly<{
  commandHandler: (
    input: CommandHandlerInput<WithdrawConsentCommand> & Readonly<{ authorization: ConsentRecordingAuthorization }>,
  ) => Promise<CommandExecutionResult<ConsentState, ConsentEvent>>;
  recordTermsConsent: (input: RecordTermsConsentInput) => Promise<CommandExecutionResult<ConsentState, ConsentEvent>>;
  recordAgreement: (input: RecordAgreementInput) => Promise<CommandExecutionResult<ConsentState, ConsentEvent>>;
  getConsent: (consentId: string) => ReturnType<typeof getConsent>;
  getConsentState: (consentId: string) => Promise<ConsentState | null>;
  listConsents: (params: ConsentListParams) => ReturnType<typeof listConsents>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export type RecordTermsConsentInput = Readonly<{
  streamId: string;
  consentId: ConsentId;
  subjectType: "user";
  userId: UserId;
  accountId: AccountId;
  recordedAt: string;
  context: EventStoreContext;
  authorization: ConsentRecordingAuthorization;
  activationAuthority: ConsentActivationAuthorityReader;
}>;

export type AgreementProof = Readonly<{
  policyKey: IdentityConsentPolicyKey;
  version: string;
  contentFingerprint: string;
}>;
type RecordAgreementInput = Omit<RecordTermsConsentInput, "subjectType"> &
  AgreementProof &
  Readonly<{ actor: ResolvedActor }>;

export function agreementScope(key: IdentityConsentPolicyKey) {
  const bundle = Object.values(consentBundleDeclarations).find(({ members }) =>
    members.some((member) => member === key),
  );
  if (!bundle) throw new IdentityDomainError("Agreement has no declared subject.");
  return bundle.subjectScope;
}

// Personal history is ordered by the decision time, even across hosts with different clocks.
export function nextConsentTime(previous: string | null): string {
  const now = Date.now();
  return new Date(previous == null ? now : Math.max(now, new Date(previous).getTime() + 1)).toISOString();
}

export function mayAgree(actor: ResolvedActor, key: IdentityConsentPolicyKey) {
  return (
    !actor.agentGrant &&
    actor.roleKey !== "guest-buyer" &&
    (agreementScope(key) === "user" || hasPermission(actor, "accounts.manage"))
  );
}

type SubjectInput = Omit<RecordTermsConsentInput, "subjectType"> & Readonly<{ subjectType: "user" | "account" }>;

export function assertTermsConsentAuthorization(input: Omit<RecordTermsConsentInput, "activationAuthority">): void {
  assertAgreementAuthorization(input, TERMS_OF_SERVICE_CONSENT_POLICY_KEY);
}

function assertAgreementAuthorization(
  input: Omit<SubjectInput, "activationAuthority">,
  policyKey: IdentityConsentPolicyKey,
) {
  const authorizationOnlyCommand: RecordConsentCommand = {
    type: "RecordConsent",
    consentId: input.consentId,
    subjectType: input.subjectType,
    userId: input.userId,
    accountId: input.accountId,
    policyKey,
    policyVersion: "authorization-only",
    recordedAt: input.recordedAt,
  };
  assertConsentAuthorizationForContext(input.authorization, input.context);
  if (input.subjectType !== agreementScope(policyKey)) {
    throw new ConsentRecordingAuthorizationError(
      "consent_subject_invalid",
      "Agreement must name its declared subject.",
    );
  }
  assertConsentRecordAuthorization(authorizationOnlyCommand, input.authorization);
  if (input.streamId !== `identity.consent-${input.consentId}`) {
    throw new IdentityDomainError("Terms Consent stream must match its Consent identity.");
  }
}

export function createConsentRuntime(deps: IdentityRuntimeDeps): ConsentServices {
  const { commandHandler: authorizedCommandHandler, repository } = createAggregateCommandHandler<
    ConsentState,
    AuthorizedConsentCommand,
    ConsentEvent
  >({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<ConsentEvent>(),
    initialState: () => initialConsentState,
    evolve: evolveConsent,
    decide: decideAuthorizedConsent,
  });

  const commandHandler: ConsentServices["commandHandler"] = async (input) => {
    const requested = input.command;
    if (requested.type !== "WithdrawConsent") {
      throw new IdentityDomainError("The generic Consent handler only admits WithdrawConsent.");
    }
    const command: WithdrawConsentCommand = Object.freeze({
      type: "WithdrawConsent",
      withdrawnAt: requested.withdrawnAt,
    });
    const context = snapshotEventStoreContext(input.context);
    assertConsentAuthorizationForContext(input.authorization, context);

    return authorizedCommandHandler({
      streamId: input.streamId,
      command: {
        command,
        authorization: input.authorization,
      },
      context,
      ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
    });
  };

  const recordConsentAgreement = async (
    input: SubjectInput,
    policyKey: IdentityConsentPolicyKey,
    proof?: AgreementProof,
  ) => {
    const request = Object.freeze({ ...input, context: snapshotEventStoreContext(input.context) });
    assertAgreementAuthorization(request, policyKey);
    const member: unknown = await resolveConsentPolicyMemberWithProvenance(request.activationAuthority, policyKey);
    assertResolvedMemberProvenance(member, policyKey);
    if (
      proof &&
      (proof.version !== member.outcome.requirement.version ||
        proof.contentFingerprint !== identityConsentPolicyPublications[policyKey].contentFingerprint)
    ) {
      throw new IdentityDomainError("Agreement changed since it was shown.");
    }
    const command: RecordConsentCommand = {
      type: "RecordConsent",
      consentId: request.consentId,
      subjectType: request.subjectType,
      userId: request.userId,
      accountId: request.accountId,
      policyKey,
      policyVersion: member.outcome.requirement.version,
      recordedAt: request.recordedAt,
    };
    const guard = consentActivationGuardAppendInput(member.guard.guard, request.context);
    if (!deps.eventStore.appendToStreams) {
      throw new Error("Terms Consent requires atomic multi-stream append.");
    }
    const loaded = await repository.load(request.streamId);
    if (
      proof &&
      loaded.state.status === "recorded" &&
      loaded.state.policyKey === policyKey &&
      loaded.state.policyVersion === command.policyVersion &&
      loaded.state.subjectType === command.subjectType &&
      loaded.state.accountId === command.accountId &&
      (command.subjectType === "account" || loaded.state.userId === command.userId)
    ) {
      return { state: loaded.state, version: loaded.version, newEvents: [], storedEvents: [] };
    }
    const newEvents = decideAuthorizedConsent(loaded.state, { command, authorization: request.authorization });
    const results = await deps.eventStore.appendToStreams([
      {
        streamId: request.streamId,
        expectedVersion: loaded.version,
        context: request.context,
        events: newEvents.map((event) => ({ eventType: event.type, payload: event.data })),
      },
      guard,
    ]);
    const storedEvents = results.find((result) => result.streamId === request.streamId)?.storedEvents ?? [];
    recordCommittedEvents(storedEvents);
    return {
      state: newEvents.reduce(evolveConsent, loaded.state),
      version: storedEvents.at(-1)?.streamVersion ?? loaded.version,
      newEvents,
      storedEvents,
    };
  };

  return {
    commandHandler,
    recordTermsConsent: (input) => recordConsentAgreement(input, TERMS_OF_SERVICE_CONSENT_POLICY_KEY),
    recordAgreement: (input) => {
      const { actor, policyKey, version, contentFingerprint } = input;
      if (
        input.authorization.kind !== "authorized-actor" ||
        actor.userId !== input.userId ||
        actor.accountId !== input.accountId ||
        !mayAgree(actor, policyKey)
      ) {
        throw new ConsentRecordingAuthorizationError(
          "consent_account_not_authorized",
          "A person authorized for this account must agree on Your agreements.",
        );
      }
      return recordConsentAgreement({ ...input, subjectType: agreementScope(policyKey) }, policyKey, {
        policyKey,
        version,
        contentFingerprint,
      });
    },
    getConsent: (consentId) => getConsent(deps.db, consentId),
    getConsentState: async (consentId) => {
      const aggregate = await repository.load(`identity.consent-${consentId}`);
      return aggregate.state.id ? aggregate.state : null;
    },
    listConsents: (params) => listConsents(deps.db, params),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "identity-consent-projection",
        handlers: buildConsentProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: "identity-consent-current-state-projection",
        handlers: buildConsentCurrentStateProjectionHandlers(deps.db),
      }),
    ],
  };
}

function snapshotEventStoreContext(context: EventStoreContext): EventStoreContext {
  return Object.freeze({
    tenantId: context.tenantId,
    audit: Object.freeze({
      performedByUserId: context.audit.performedByUserId,
      forAccountId: context.audit.forAccountId,
    }),
    ...(context.trace === undefined ? {} : { trace: Object.freeze({ ...context.trace }) }),
  });
}
