import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { EventStreamTooLongError, readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";
import {
  buildCreatePolicyDocumentCommand,
  buildRevisePolicyDocumentCommand,
  type CreatePolicyDocumentParams,
  type RevisePolicyDocumentParams,
} from "./commands";
import { createPolicyCache, type PolicyCache } from "./cache";
import {
  assertConsentCapablePolicyKey,
  consentActivationAuthorityStreamId,
  consentActivationGuardAppendInput,
  ConsentActivationAuthorityError,
  ConsentActivationHistoryError,
  decideConsentActivationAuthority,
  decodeConsentActivationAuthorityEvent,
  evolveConsentActivationAuthority,
  initialConsentActivationAuthorityState,
  readConsentActivationAuthority,
  type ConsentActivationAuthorityCommand,
  type ConsentActivationAuthorityEvent,
  type ConsentActivationAuthorityState,
  type ValidatedConsentActivationAuthoritySnapshot,
  type ValidatedConsentActivationGuard,
} from "./consent-activation-authority";
import type { PolicyDefinition } from "./define-policy";
import {
  decidePolicyDocument,
  evolvePolicyDocument,
  initialPolicyDocumentState,
  PlatformPolicyDomainError,
  type PolicyDocumentCommand,
  type PolicyDocumentEvent,
  type PolicyDocumentState,
} from "./domain";
import { buildPolicyDocumentProjectionHandlers } from "./projection";
import { getPolicyDocument, listPolicyDocumentHistory, listPolicyRegistry } from "./queries";
import {
  createFirstPolicyDocument,
  createPolicyDocumentOutOfForce,
  replacePolicyDocument,
  revisePolicyDocumentInForce,
  type FirstPolicyDocumentParams,
  type ReplacePolicyDocumentParams,
} from "./replacement";
import { createPolicyResolver, type ResolvedPolicy } from "./resolver";
/**
 * Policy document streams are keyed by document id under this fixed,
 * mechanism-level prefix -- deliberately NOT the mounting context's own
 * stream prefix (e.g. `commercial-terms.`), since one shared aggregate type
 * is reused by every context that adopts `definePolicy`. The generic
 * bounded-context-runtime auto-wires each unmapped `ProjectionHandlerSet`
 * into a "local projection subscription" that defaults its stream-prefix
 * filter to `${contextName}.` -- without declaring this prefix explicitly
 * below, that default would never match `platform-policy.document-*`
 * streams, and the projection would silently never catch up (a mounting
 * context's own read model would stay empty regardless of how many policy
 * documents are created).
 */
import { policyDocumentStreamId, POLICY_DOCUMENT_STREAM_PREFIX } from "./policy-document-stream";

export type PolicyRuntimeDeps = Readonly<{
  eventStore: EventStore;
  db: PgQueryable;
  cache?: PolicyCache;
  now?: () => Date;
  /**
   * The adopting context, named as the source of each policy document write's
   * commit receipt and wake. Its document projection subscribes under that
   * name, so a read that carries the receipt waits for it; without it the
   * receipt names the stream's `platform-policy` prefix, which no subscription
   * answers to.
   */
  commitSourceContextName?: string;
}>;

export type PolicyConsoleWritePort = Pick<
  PolicyRuntime,
  "createPolicyDocument" | "replacePolicyDocument" | "resolvePolicy"
> &
  Readonly<{
    revisePolicyDocument: <Value>(
      definition: PolicyDefinition<Value>,
      documentId: string,
      params: RevisePolicyDocumentParams<Value>,
      context: EventStoreContext,
    ) => Promise<{ documentId: string; version: number }>;
  }>;

export type PolicyConsoleCrossContextSource = Readonly<{
  contextName: string;
  db: PgQueryable;
  definitions: readonly PolicyDefinition<JsonValue>[];
  write: PolicyConsoleWritePort;
}>;

/** Narrow the API host's heterogeneous service record to its policy capability. */
export function readPolicyConsoleWritePort(services: unknown): PolicyConsoleWritePort | undefined {
  if (!services || typeof services !== "object" || !("policies" in services)) return undefined;
  const { policies } = services;
  return isPolicyConsoleWritePort(policies) ? policies : undefined;
}

function isPolicyConsoleWritePort(value: unknown): value is PolicyConsoleWritePort {
  return (
    !!value &&
    typeof value === "object" &&
    "createPolicyDocument" in value &&
    typeof value.createPolicyDocument === "function" &&
    "replacePolicyDocument" in value &&
    typeof value.replacePolicyDocument === "function" &&
    "revisePolicyDocument" in value &&
    typeof value.revisePolicyDocument === "function" &&
    "resolvePolicy" in value &&
    typeof value.resolvePolicy === "function"
  );
}

/** Reuse the owning context's initialized policy runtime and its cache for every call. */
export function lazyPolicyConsoleWritePort(
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleWritePort {
  function requirePolicies(): PolicyConsoleWritePort {
    const policies = getPolicies();
    if (!policies) throw new Error("Cross-context policy runtime is unavailable.");
    return policies;
  }

  return {
    createPolicyDocument: (definition, params, context) =>
      requirePolicies().createPolicyDocument(definition, params, context),
    replacePolicyDocument: (definition, params, context) =>
      requirePolicies().replacePolicyDocument(definition, params, context),
    revisePolicyDocument: (definition, documentId, params, context) =>
      requirePolicies().revisePolicyDocument(definition, documentId, params, context),
    resolvePolicy: (definition, params) => requirePolicies().resolvePolicy(definition, params),
  };
}

/**
 * The Consent Activation Authority surface a mounting context uses. It is
 * deliberately separate from `resolvePolicy`: `resolvePolicy` answers "what
 * value does this policy carry", reading the cached document projection, while
 * this surface answers "is this key activated, at which version, and what
 * token guards that answer" -- always from the authority event stream.
 * Every read and command result has crossed Platform Policy's canonical
 * snapshot decoder; `guardAppendInput` accepts only the decoder-minted guard.
 *
 * `register` is the no-options entry point: declaring a policy key
 * consent-CAPABLE takes a definition and a context, and leaves the key
 * inactive. Only `activate` activates.
 */
export type ConsentActivationAuthorityRuntime = Readonly<{
  streamIdFor: (policyKey: string) => string;
  read: (policyKey: string) => Promise<ValidatedConsentActivationAuthoritySnapshot>;
  register: (
    definition: PolicyDefinition<unknown>,
    context: EventStoreContext,
  ) => Promise<ValidatedConsentActivationAuthoritySnapshot>;
  activate: (
    definition: PolicyDefinition<unknown>,
    params: Readonly<{ version: string; documentId: string; actorUserId: string; activatedAt?: string }>,
    context: EventStoreContext,
  ) => Promise<ValidatedConsentActivationAuthoritySnapshot>;
  deactivate: (
    definition: PolicyDefinition<unknown>,
    params: Readonly<{ actorUserId: string; deactivatedAt?: string }>,
    context: EventStoreContext,
  ) => Promise<ValidatedConsentActivationAuthoritySnapshot>;
  guardAppendInput: (guard: ValidatedConsentActivationGuard, context: EventStoreContext) => AppendToStreamInput;
}>;

export type PolicyRuntime = Readonly<{
  activateConsentPolicyVersion: (
    definition: PolicyDefinition<Readonly<{ version: string }>>,
    params: Readonly<{ version: string; documentId: string; actorUserId: string; advanceOnly?: boolean }>,
    context: EventStoreContext,
  ) => Promise<ValidatedConsentActivationAuthoritySnapshot>;
  commandHandler: CommandHandler<PolicyDocumentCommand, PolicyDocumentState, PolicyDocumentEvent>;
  /**
   * An active document goes through `replacePolicyDocument` with nothing to
   * replace, so two created at the same moment cannot both be in force. Any
   * other goes through `createPolicyDocumentOutOfForce`.
   */
  createPolicyDocument: <Value>(
    definition: PolicyDefinition<Value>,
    params: Omit<CreatePolicyDocumentParams<Value>, "documentId">,
    context: EventStoreContext,
  ) => Promise<{ documentId: string; version: number }>;
  /**
   * Creates a document under a caller-chosen id. The event stream is the only
   * authority: the append requires `no_stream`, and no projection-based
   * active-overlap precheck runs, so a duplicate id can never append a second
   * create even while the read model lags.
   */
  createPolicyDocumentWithId: <Value>(
    definition: PolicyDefinition<Value>,
    documentId: string,
    params: Omit<CreatePolicyDocumentParams<Value>, "documentId">,
    context: EventStoreContext,
  ) => Promise<{ documentId: string; version: number }>;
  /** For bootstrap only. Does nothing once the policy has had a document. See `createFirstPolicyDocument` in `replacement.ts`. */
  createFirstPolicyDocument: <Value>(
    definition: PolicyDefinition<Value>,
    params: FirstPolicyDocumentParams<Value>,
    context: EventStoreContext,
  ) => Promise<void>;
  /**
   * Stores a new document and ends the one it replaces in one append, after
   * every check. See `replacePolicyDocument` in `replacement.ts`.
   */
  replacePolicyDocument: <Value>(
    definition: PolicyDefinition<Value>,
    params: ReplacePolicyDocumentParams<Value>,
    context: EventStoreContext,
  ) => Promise<{ documentId: string; version: number }>;
  /**
   * A revision that leaves the document active goes through
   * `revisePolicyDocumentInForce`, so it cannot be stored beside another
   * document put in force at the same moment.
   *
   * `options.expectedVersion`, when given, reaches the append boundary: a
   * revision against a stream that has moved since that version appends
   * nothing and rejects with the event store's concurrency conflict.
   */
  revisePolicyDocument: <Value>(
    definition: PolicyDefinition<Value>,
    documentId: string,
    params: RevisePolicyDocumentParams<Value>,
    context: EventStoreContext,
    options?: Readonly<{ expectedVersion?: number }>,
  ) => Promise<{ documentId: string; version: number }>;
  /**
   * Authoritative document state from a complete replay of the document's
   * event stream through the aggregate repository (never the projection).
   * An absent document reads as the initial state at version 0.
   */
  readPolicyDocumentState: (documentId: string) => Promise<Readonly<{ state: PolicyDocumentState; version: number }>>;
  resolvePolicy: <Value>(
    definition: PolicyDefinition<Value>,
    params?: Readonly<{ at?: string }>,
  ) => Promise<ResolvedPolicy<Value>>;
  getPolicyDocument: (documentId: string) => ReturnType<typeof getPolicyDocument>;
  listPolicyDocumentHistory: (documentId: string) => ReturnType<typeof listPolicyDocumentHistory>;
  listPolicyRegistry: () => ReturnType<typeof listPolicyRegistry>;
  invalidateCache: (policyKey: string) => void;
  consentActivation: ConsentActivationAuthorityRuntime;
  projectors: readonly ProjectionHandlerSet[];
}>;

export class ConsentActivationDocumentError extends PlatformPolicyDomainError {
  constructor(
    public readonly code:
      | "document_not_found"
      | "document_policy_mismatch"
      | "document_version_mismatch"
      | "document_invalid"
      | "atomic_append_unavailable",
  ) {
    super(code);
    this.name = "ConsentActivationDocumentError";
  }
}

/**
 * Composes the shared platform-policy machinery into one runtime: a context
 * mounts `projectors` alongside its own, and calls `createPolicyDocument` /
 * `revisePolicyDocument` / `resolvePolicy` from its own feature code. The
 * cache is shared between the projection handlers and the resolver, so in a
 * process that applies the projection a revision invalidates exactly the
 * reads that depend on it. A process that mounts this runtime without
 * applying the projection follows the read model within
 * `POLICY_CACHE_MAX_AGE_MS`, and either kind keeps serving the set it last
 * loaded while a refresh fails (see `createPolicyResolver`).
 */
export function createPolicyRuntime(deps: PolicyRuntimeDeps): PolicyRuntime {
  const cache = deps.cache ?? createPolicyCache();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<PolicyDocumentEvent>(),
    initialState: () => initialPolicyDocumentState,
    evolve: evolvePolicyDocument,
    decide: decidePolicyDocument,
    commitSourceContextName: deps.commitSourceContextName,
  });
  const resolver = createPolicyResolver({ db: deps.db, cache, now: deps.now });
  const now = deps.now ?? (() => new Date());
  const { commandHandler: consentActivationCommandHandler } = createAggregateCommandHandler<
    ConsentActivationAuthorityState,
    ConsentActivationAuthorityCommand,
    ConsentActivationAuthorityEvent
  >({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<ConsentActivationAuthorityEvent>(),
    initialState: () => initialConsentActivationAuthorityState,
    evolve: evolveConsentActivationAuthority,
    decide: decideConsentActivationAuthority,
  });

  async function readConsentActivation(policyKey: string) {
    assertConsentCapablePolicyKey(policyKey);
    try {
      return await readConsentActivationAuthority(deps.eventStore, policyKey);
    } catch (error) {
      if (error instanceof ConsentActivationAuthorityError && error.code !== "history_too_long") {
        throw new ConsentActivationHistoryError(error.code, error.message);
      }
      throw error;
    }
  }

  async function runConsentActivationCommand(
    policyKey: string,
    command: ConsentActivationAuthorityCommand,
    context: EventStoreContext,
  ) {
    // The command handler folds stored events as they are, so the history is
    // checked before anything is appended, and the append is bound to the
    // revision that was checked.
    const { guard } = await readConsentActivation(policyKey);
    await consentActivationCommandHandler({
      streamId: consentActivationAuthorityStreamId(policyKey),
      command,
      context,
      expectedVersion: guard.expectedVersion,
    });

    // Re-read rather than deriving the snapshot from the command result: the
    // authority state and its guard token must always be minted together from
    // one replay of the authority stream.
    return readConsentActivation(policyKey);
  }

  const consentActivation: ConsentActivationAuthorityRuntime = {
    streamIdFor: consentActivationAuthorityStreamId,
    read: readConsentActivation,
    register: (definition, context) =>
      runConsentActivationCommand(
        definition.policyKey,
        {
          type: "RegisterConsentCapablePolicy",
          policyKey: definition.policyKey,
          contextName: definition.contextName,
          schemaSummary: definition.schemaSummary,
          registeredAt: now().toISOString(),
        },
        context,
      ),
    activate: (definition, params, context) =>
      runConsentActivationCommand(
        definition.policyKey,
        {
          type: "ActivateConsentPolicyVersion",
          policyKey: definition.policyKey,
          version: params.version,
          documentId: params.documentId,
          activatedAt: params.activatedAt ?? now().toISOString(),
          actorUserId: params.actorUserId,
        },
        context,
      ),
    deactivate: (definition, params, context) =>
      runConsentActivationCommand(
        definition.policyKey,
        {
          type: "DeactivateConsentPolicy",
          policyKey: definition.policyKey,
          deactivatedAt: params.deactivatedAt ?? now().toISOString(),
          actorUserId: params.actorUserId,
        },
        context,
      ),
    guardAppendInput: consentActivationGuardAppendInput,
  };

  return {
    commandHandler,
    async activateConsentPolicyVersion(definition, params, context) {
      const appendToStreams = deps.eventStore.appendToStreams;
      if (!appendToStreams) {
        throw new ConsentActivationDocumentError("atomic_append_unavailable");
      }
      const documentStreamId = policyDocumentStreamId(params.documentId);
      const documentEvents = await readCompleteStream(deps.eventStore, {
        streamId: documentStreamId,
        maxEvents: 9_999,
      });
      const documentCodec = createPassthroughDomainEventCodec<PolicyDocumentEvent>();
      let document = initialPolicyDocumentState;
      for (const stored of documentEvents) {
        document = evolvePolicyDocument(document, documentCodec.decode(stored));
      }
      if (document.documentId === null) {
        throw new ConsentActivationDocumentError("document_not_found");
      }
      if (document.documentId !== params.documentId || document.policyKey !== definition.policyKey) {
        throw new ConsentActivationDocumentError("document_policy_mismatch");
      }
      let version: string;
      try {
        version = definition.decodeValue(document.value).version;
      } catch {
        throw new ConsentActivationDocumentError("document_invalid");
      }
      if (version !== params.version) {
        throw new ConsentActivationDocumentError("document_version_mismatch");
      }

      // Registration can survive interruption, but cannot itself activate a key.
      await consentActivation.read(definition.policyKey);
      await consentActivation.register(definition, context);
      const authorityStreamId = consentActivationAuthorityStreamId(definition.policyKey);
      const authorityEvents = await readCompleteStream(deps.eventStore, {
        streamId: authorityStreamId,
        maxEvents: 9_999,
      });
      let authority = initialConsentActivationAuthorityState;
      for (const stored of authorityEvents) {
        authority = evolveConsentActivationAuthority(authority, decodeConsentActivationAuthorityEvent(stored));
      }
      const events = decideConsentActivationAuthority(authority, {
        type: "ActivateConsentPolicyVersion",
        policyKey: definition.policyKey,
        ...params,
        activatedAt: now().toISOString(),
      });
      const codec = createPassthroughDomainEventCodec<ConsentActivationAuthorityEvent>();
      if (authorityEvents.length + events.length > 9_999) {
        throw new EventStreamTooLongError(authorityStreamId, 9_999);
      }
      await appendToStreams([
        {
          streamId: documentStreamId,
          expectedVersion: documentEvents.at(-1)?.streamVersion ?? "no_stream",
          events: [],
          context,
        },
        {
          streamId: authorityStreamId,
          expectedVersion: authorityEvents.at(-1)?.streamVersion ?? "no_stream",
          events: events.map(codec.encode),
          context,
        },
      ]);
      return consentActivation.read(definition.policyKey);
    },
    async createPolicyDocument(definition, params, context) {
      if (params.status === "active") {
        return replacePolicyDocument(deps, definition, { ...params, replacesDocumentId: null }, context);
      }
      return createPolicyDocumentOutOfForce(deps, definition, params, context);
    },
    createFirstPolicyDocument: (definition, params, context) =>
      createFirstPolicyDocument(deps, definition, params, context),
    async createPolicyDocumentWithId(definition, documentId, params, context) {
      if (documentId.trim() !== documentId) {
        // The domain trims the id it records; reject rather than let the
        // recorded id diverge from the stream it is addressed by.
        throw new PlatformPolicyDomainError("Policy document id must not have surrounding whitespace.");
      }
      const command = buildCreatePolicyDocumentCommand(definition, { ...params, documentId });
      const result = await commandHandler({
        streamId: policyDocumentStreamId(documentId),
        command,
        context,
        expectedVersion: "no_stream",
      });
      return { documentId, version: result.version };
    },
    replacePolicyDocument: (definition, params, context) => replacePolicyDocument(deps, definition, params, context),
    async revisePolicyDocument(definition, documentId, params, context, options) {
      if (params.status === "active") {
        const { eventStore, db, commitSourceContextName } = deps;
        return revisePolicyDocumentInForce(
          { eventStore, db, commitSourceContextName, loadDocument: repository.load },
          definition,
          documentId,
          params,
          context,
          options?.expectedVersion,
        );
      }
      const command = buildRevisePolicyDocumentCommand(definition, params);
      const result = await commandHandler({
        streamId: policyDocumentStreamId(documentId),
        command,
        context,
        ...(options?.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
      });
      return { documentId, version: result.version };
    },
    async readPolicyDocumentState(documentId) {
      const { state, version } = await repository.load(policyDocumentStreamId(documentId));
      return { state, version };
    },
    resolvePolicy: resolver.resolvePolicy,
    getPolicyDocument: (documentId) => getPolicyDocument(deps.db, documentId),
    listPolicyDocumentHistory: (documentId) => listPolicyDocumentHistory(deps.db, documentId),
    listPolicyRegistry: () => listPolicyRegistry(deps.db),
    invalidateCache: cache.invalidate,
    consentActivation,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "platform-policy-document-projection",
        handlers: buildPolicyDocumentProjectionHandlers(deps.db, { onPolicyRevised: cache.invalidate }),
        streamPrefixes: [POLICY_DOCUMENT_STREAM_PREFIX],
      }),
    ],
  };
}
