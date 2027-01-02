import { createHash } from "node:crypto";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import {
  EVENT_STORE_READ_PAGE_SIZE_MAX,
  type AppendToStreamInput,
  type EventStoreContext,
  type GlobalPosition,
} from "@chase-sets/event-core/storage";
import { isPgCommitOutcomeUnknown, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";
import {
  buildCreatePolicyDocumentCommand,
  buildRevisePolicyDocumentCommand,
  type CreatePolicyDocumentParams,
  type RevisePolicyDocumentParams,
} from "./commands";
import type { PolicyDefinition } from "./define-policy";
import {
  decidePolicyDocument,
  initialPolicyDocumentState,
  PlatformPolicyDomainError,
  type PolicyDocumentCommand,
  type PolicyDocumentEvent,
  type PolicyDocumentState,
  type PolicyDocumentStatus,
} from "./domain";
import { policyDocumentStreamId, POLICY_DOCUMENT_STREAM_PREFIX } from "./policy-document-stream";

export type ReplacePolicyDocumentParams<Value> = Omit<CreatePolicyDocumentParams<Value>, "documentId"> &
  Readonly<{
    /** The document in force that ends where the new one starts, or earlier if it already does. Null when none is. */
    replacesDocumentId: string | null;
    /** Another document of the same policy that changes with it, at the version the caller read. */
    alsoRevises?: Readonly<{
      documentId: string;
      expectedVersion: number;
      params: RevisePolicyDocumentParams<Value>;
    }>;
  }>;

export type ReplacePolicyDocumentDeps = Readonly<{
  eventStore: EventStore;
  db: PgQueryable;
  commitSourceContextName?: string;
}>;

export const POLICY_CHANGED_MESSAGE =
  "This policy was changed a moment ago. Look at it again, then repeat your change.";

/** Whether the store refused the change. It gives a COMMIT without an answer the same code, and that may be stored. */
export function isPolicyConcurrencyConflict(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "concurrency_conflict" &&
    !isPgCommitOutcomeUnknown(error)
  );
}

/**
 * Stores a new policy document and ends the one it replaces, in one append after every check, so a refusal leaves the
 * policy in force as it was.
 *
 * The checks read the projection, which can lag, so the append also has to prove that nothing moved since. Every
 * document of the policy must still be at the version the projection showed, one out of force included, because a
 * revision can put it in force. A new document made meanwhile is caught by the id it took: see `unseenDocumentIds`.
 * `revisePolicyDocumentInForce` proves the same.
 */
export async function replacePolicyDocument<Value>(
  deps: ReplacePolicyDocumentDeps,
  definition: PolicyDefinition<Value>,
  params: ReplacePolicyDocumentParams<Value>,
  context: EventStoreContext,
): Promise<{ documentId: string; version: number }> {
  const { eventStore } = deps;
  if (!eventStore.appendToStreams) throw new PlatformPolicyDomainError("Atomic policy writes are unavailable.");

  const { replacesDocumentId, alsoRevises, ...created } = params;
  const policy = await readPolicyDocuments(deps.db, definition.policyKey);
  const { documents } = policy;
  const unseen = unseenDocumentIds(
    policy,
    alsoRevises && { documentId: alsoRevises.documentId, version: alsoRevises.expectedVersion },
  );
  const documentId = (created.status === "active" ? unseen.active : unseen.inactive)[0]!;
  const windows = documents.filter((document) => document.status === "active");
  const command = buildCreatePolicyDocumentCommand(definition, { ...created, documentId });

  const replaced = windows.find((window) => window.documentId === replacesDocumentId);
  if (replacesDocumentId !== null && !replaced) throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
  if (replaced && Date.parse(created.effectiveFrom) <= Date.parse(replaced.effectiveFrom)) {
    throw new PlatformPolicyDomainError(
      `The new policy must start after the one it replaces, which started at ${replaced.effectiveFrom}.`,
    );
  }
  // One that already ends by then keeps its end: a later one would cover what is scheduled in between.
  const endsReplaced = replaced && overlaps(replaced, { effectiveFrom: created.effectiveFrom, effectiveUntil: null });
  if (created.status === "active") {
    assertNoOverlap(
      definition.policyKey,
      windows.filter((window) => window !== replaced),
      created,
    );
  }

  const input = (
    id: string,
    expectedVersion: AppendToStreamInput["expectedVersion"],
    change: PolicyDocumentCommand | null,
  ) =>
    streamInput(
      deps,
      context,
      id,
      expectedVersion,
      change
        ? decidePolicyDocument(
            change.type === "CreatePolicyDocument"
              ? initialPolicyDocumentState
              : { ...initialPolicyDocumentState, documentId: id, policyKey: definition.policyKey },
            change,
          )
        : [],
    );
  const inputs = [
    ...[...unseen.active, ...unseen.inactive].map((id) => input(id, "no_stream", id === documentId ? command : null)),
    ...documents
      .filter((document) => document.documentId !== alsoRevises?.documentId)
      .map((window) =>
        input(
          window.documentId,
          window.streamVersion,
          window === replaced && endsReplaced
            ? buildRevisePolicyDocumentCommand(definition, {
                value: definition.decodeValue(window.value as JsonValue),
                status: "active",
                effectiveFrom: window.effectiveFrom,
                effectiveUntil: created.effectiveFrom,
                actorUserId: created.actorUserId,
              })
            : null,
        ),
      ),
    ...(alsoRevises
      ? [
          input(
            alsoRevises.documentId,
            alsoRevises.expectedVersion,
            buildRevisePolicyDocumentCommand(definition, alsoRevises.params),
          ),
        ]
      : []),
  ];

  try {
    await appendTogether(deps, inputs);
  } catch (error) {
    if (isPolicyConcurrencyConflict(error)) throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
    throw error;
  }
  return { documentId, version: 1 };
}

/**
 * Stores a new policy document that is not in force. Nothing about the policy has to stay as it was for that, but the
 * document takes the next id of its kind, so a change that puts another one in force and cannot see it yet is refused.
 * Ids that others have taken since the policy was read are passed by one at a time, which keeps them without a gap.
 */
export async function createPolicyDocumentOutOfForce<Value>(
  deps: ReplacePolicyDocumentDeps,
  definition: PolicyDefinition<Value>,
  params: Omit<CreatePolicyDocumentParams<Value>, "documentId">,
  context: EventStoreContext,
): Promise<{ documentId: string; version: number }> {
  if (!deps.eventStore.appendToStreams) throw new PlatformPolicyDomainError("Atomic policy writes are unavailable.");

  const { inactiveCreates } = await readPolicyDocuments(deps.db, definition.policyKey);
  for (let taken = 0; taken < 20; taken += 1) {
    const documentId = deriveDocumentId(definition.policyKey, "inactive", inactiveCreates + taken);
    const events = decidePolicyDocument(
      initialPolicyDocumentState,
      buildCreatePolicyDocumentCommand(definition, { ...params, documentId }),
    );
    try {
      await appendTogether(deps, [streamInput(deps, context, documentId, "no_stream", events)]);
      return { documentId, version: 1 };
    } catch (error) {
      if (!isPolicyConcurrencyConflict(error)) throw error;
    }
  }
  throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
}

/**
 * Revises a document that is in force afterwards, in one append with the proof that no other document of the policy
 * was put in force meanwhile: every other document is still at the version the projection showed, and the ids a
 * document it did not show can have are still free. A document out of force must be shown itself before it is put in
 * force, because one stored under a random id by an earlier release is not caught by its id.
 *
 * With `expectedVersion`, a document that moved past it rejects with the event store's own conflict.
 */
export async function revisePolicyDocumentInForce<Value>(
  deps: ReplacePolicyDocumentDeps &
    Readonly<{
      loadDocument: (streamId: string) => Promise<Readonly<{ state: PolicyDocumentState; version: number }>>;
    }>,
  definition: PolicyDefinition<Value>,
  documentId: string,
  params: RevisePolicyDocumentParams<Value>,
  context: EventStoreContext,
  expectedVersion?: number,
): Promise<{ documentId: string; version: number }> {
  if (!deps.eventStore.appendToStreams) throw new PlatformPolicyDomainError("Atomic policy writes are unavailable.");

  const command = buildRevisePolicyDocumentCommand(definition, params);
  const policy = await readPolicyDocuments(deps.db, definition.policyKey);
  const others = policy.documents.filter((document) => document.documentId !== documentId);
  assertNoOverlap(
    definition.policyKey,
    others.filter((document) => document.status === "active"),
    params,
  );
  const current = await deps.loadDocument(policyDocumentStreamId(documentId));
  const events = decidePolicyDocument(current.state, command);
  const version = expectedVersion ?? current.version;
  const shown = others.length < policy.documents.length;
  if (!shown && current.state.status !== "active") throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
  const unseen = unseenDocumentIds(policy, { documentId, version: current.version });

  try {
    await appendTogether(deps, [
      streamInput(deps, context, documentId, version, events),
      ...[...unseen.active, ...unseen.inactive].map((id) => streamInput(deps, context, id, "no_stream", [])),
      ...others.map((document) => streamInput(deps, context, document.documentId, document.streamVersion, [])),
    ]);
  } catch (error) {
    if (!isPolicyConcurrencyConflict(error)) throw error;
    if (expectedVersion !== undefined) {
      const { version: now } = await deps.loadDocument(policyDocumentStreamId(documentId));
      if (now !== expectedVersion) throw error;
    }
    throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
  }
  return { documentId, version: version + events.length };
}

function streamInput(
  deps: ReplacePolicyDocumentDeps,
  context: EventStoreContext,
  documentId: string,
  expectedVersion: AppendToStreamInput["expectedVersion"],
  events: readonly PolicyDocumentEvent[],
): AppendToStreamInput {
  return {
    streamId: policyDocumentStreamId(documentId),
    ...(deps.commitSourceContextName ? { wakeSourceContextName: deps.commitSourceContextName } : {}),
    expectedVersion,
    context,
    events: events.map(createPassthroughDomainEventCodec<PolicyDocumentEvent>().encode),
  };
}

/** Always in the same stream order, so two changes of one policy wait for each other and never deadlock. */
async function appendTogether(deps: ReplacePolicyDocumentDeps, inputs: readonly AppendToStreamInput[]): Promise<void> {
  const results = await deps.eventStore.appendToStreams!(
    [...inputs].sort((left, right) => (left.streamId < right.streamId ? -1 : 1)),
  );
  recordCommittedEvents(
    results.flatMap((result) => result.storedEvents),
    deps.commitSourceContextName,
  );
}

export type FirstPolicyDocumentParams<Value> = Omit<CreatePolicyDocumentParams<Value>, "documentId" | "status">;

/**
 * For bootstrap: puts a policy's first document in force, unless the policy has had a document before, in force or not.
 *
 * Only the stored events decide. The read model can be empty while it is rebuilt, and a document stored by an earlier
 * release has a random id that no derived one runs into. A document stored after the events were read was the policy's
 * first, so it took the first id of its kind: the append proves that both are still free.
 */
export async function createFirstPolicyDocument<Value>(
  deps: ReplacePolicyDocumentDeps,
  definition: PolicyDefinition<Value>,
  params: FirstPolicyDocumentParams<Value>,
  context: EventStoreContext,
): Promise<void> {
  if (!deps.eventStore.appendToStreams) throw new PlatformPolicyDomainError("Atomic policy writes are unavailable.");
  if (await hasStoredPolicyDocument(deps.eventStore, definition.policyKey)) return;

  const documentId = deriveDocumentId(definition.policyKey, "active", 0);
  const events = decidePolicyDocument(
    initialPolicyDocumentState,
    buildCreatePolicyDocumentCommand(definition, { ...params, status: "active", documentId }),
  );
  try {
    await appendTogether(deps, [
      streamInput(deps, context, documentId, "no_stream", events),
      streamInput(deps, context, deriveDocumentId(definition.policyKey, "inactive", 0), "no_stream", []),
    ]);
  } catch (error) {
    if (!isPolicyConcurrencyConflict(error) && !isPgCommitOutcomeUnknown(error)) throw error;
    // The store reports a lock timeout or a cancelled statement the same way, and then nobody stored a document.
    // After a COMMIT without an answer, the events tell whether it was stored.
    if (!(await hasStoredPolicyDocument(deps.eventStore, definition.policyKey))) throw error;
  }
}

/** Every document starts with a created event, so those alone answer it. */
async function hasStoredPolicyDocument(eventStore: EventStore, policyKey: string): Promise<boolean> {
  let afterGlobalPosition: GlobalPosition | undefined;
  for (;;) {
    const created = await eventStore.readAll({
      ...(afterGlobalPosition === undefined ? {} : { afterGlobalPosition }),
      eventTypes: ["platform-policy.document.created"],
      streamPrefixes: [POLICY_DOCUMENT_STREAM_PREFIX],
      limit: EVENT_STORE_READ_PAGE_SIZE_MAX,
    });
    if (created.some(({ payload }) => (payload as Readonly<{ policyKey?: unknown }>).policyKey === policyKey))
      return true;
    if (created.length < EVENT_STORE_READ_PAGE_SIZE_MAX) return false;
    afterGlobalPosition = created.at(-1)!.globalPosition;
  }
}

type ShownPolicyDocument = Readonly<{
  documentId: string;
  status: string;
  value: unknown;
  effectiveFrom: string;
  effectiveUntil: string | null;
  streamVersion: number;
}>;

type ShownPolicy = Readonly<{
  policyKey: string;
  /** How many of the policy's recorded revisions were active, the creates included. */
  activeRevisions: number;
  /** How many of its documents were created out of force. */
  inactiveCreates: number;
  documents: readonly ShownPolicyDocument[];
}>;

/** The policy's documents and its two counts, which only grow. One statement, so they describe the same moment. */
async function readPolicyDocuments(db: PgQueryable, policyKey: string): Promise<ShownPolicy> {
  const result = await db.query<
    Readonly<{
      active_revisions: string;
      inactive_creates: string;
      document_id: string | null;
      status: string;
      value: unknown;
      effective_from: string | Date;
      effective_until: string | Date | null;
      stream_version: string;
    }>
  >(
    `SELECT revisions.active_revisions, revisions.inactive_creates,
            document.document_id, document.status, document.value,
            document.effective_from, document.effective_until, document.stream_version::text
     FROM (
       SELECT count(*) FILTER (WHERE status = 'active')::text AS active_revisions,
              count(*) FILTER (WHERE status = 'inactive' AND event_type = 'created')::text AS inactive_creates
       FROM platform_policy_document_history
       WHERE policy_key = $1
     ) AS revisions
     LEFT JOIN platform_policy_documents AS document
       ON document.policy_key = $1`,
    [policyKey],
  );
  return {
    policyKey,
    activeRevisions: Number(result.rows[0]?.active_revisions ?? 0),
    inactiveCreates: Number(result.rows[0]?.inactive_creates ?? 0),
    documents: result.rows.flatMap((row) =>
      row.document_id === null
        ? []
        : [
            {
              documentId: row.document_id,
              status: row.status,
              value: row.value,
              effectiveFrom: new Date(row.effective_from).toISOString(),
              effectiveUntil: row.effective_until === null ? null : new Date(row.effective_until).toISOString(),
              streamVersion: Number(row.stream_version),
            },
          ],
    ),
  };
}

/**
 * The ids a document can have that was stored since the policy was read. While they are free there is none, and so
 * nothing else of the policy was put in force either, apart from the documents that were shown.
 *
 * A document created in force is numbered by the active revisions before it, one created out of force by the documents
 * created out of force before it. The two are numbered apart, so the ids an earlier release gave, and gives again after
 * a rollback, stay where they are.
 *
 * `changed` is the document that this change revises itself, at the version it was loaded. It may be ahead of what was
 * shown. Each version it is ahead can have moved the next id by one.
 */
function unseenDocumentIds(
  policy: ShownPolicy,
  changed?: Readonly<{ documentId: string; version: number }>,
): Readonly<Record<PolicyDocumentStatus, readonly string[]>> {
  const shown = policy.documents.find((document) => document.documentId === changed?.documentId)?.streamVersion ?? 0;
  const ahead = Math.max(0, (changed?.version ?? shown) - shown);
  const ids = (status: PolicyDocumentStatus, count: number) =>
    Array.from({ length: ahead + 1 }, (_, index) => deriveDocumentId(policy.policyKey, status, count + index)).filter(
      (id) => id !== changed?.documentId,
    );
  return { active: ids("active", policy.activeRevisions), inactive: ids("inactive", policy.inactiveCreates) };
}

type Window = Readonly<{ effectiveFrom: string; effectiveUntil: string | null }>;

function overlaps(left: Window, right: Window): boolean {
  const end = (window: Window) => (window.effectiveUntil === null ? Infinity : Date.parse(window.effectiveUntil));
  return Date.parse(left.effectiveFrom) < end(right) && Date.parse(right.effectiveFrom) < end(left);
}

function assertNoOverlap(policyKey: string, windows: readonly ShownPolicyDocument[], wanted: Window): void {
  const overlap = windows.find((window) => overlaps(window, wanted));
  if (overlap) {
    throw new PlatformPolicyDomainError(
      `Active policy document ${overlap.documentId} already covers policy '${policyKey}' for that effective window.`,
    );
  }
}

/** 26 characters a ULID can hold, so the id reads like any other policy document's. */
function deriveDocumentId(policyKey: string, status: PolicyDocumentStatus, count: number): string {
  const name = status === "active" ? `${policyKey}\n${count}` : `${policyKey}\n${status}\n${count}`;
  return `pol_0${createHash("sha256").update(name).digest("hex").slice(0, 25).toUpperCase()}`;
}
