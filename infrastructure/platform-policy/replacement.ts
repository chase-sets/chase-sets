import { createHash } from "node:crypto";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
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
} from "./domain";
import { policyDocumentStreamId } from "./policy-document-stream";

export type ReplacePolicyDocumentParams<Value> = Omit<CreatePolicyDocumentParams<Value>, "documentId"> &
  Readonly<{
    /** The document in force that ends where the new one starts, or null when none is in force. */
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

export function isPolicyConcurrencyConflict(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict";
}

/**
 * Stores a new policy document and ends the one it replaces, in one append after every check, so a refusal leaves the
 * policy in force as it was.
 *
 * The checks read the projection, which can lag, so the append also has to prove that nothing moved since. Every
 * active document must still be at the version the projection showed. A new document made meanwhile is caught by the
 * id: it is derived from how often the policy has been in force, so two replacements that saw the same policy write
 * the same stream and the second one is refused.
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
  const { activeRevisions, windows } = await readActivePolicyWindows(deps.db, definition.policyKey);
  const documentId = nextDocumentId(definition.policyKey, activeRevisions);
  const command = buildCreatePolicyDocumentCommand(definition, { ...created, documentId });

  const replaced = windows.find((window) => window.documentId === replacesDocumentId);
  if (replacesDocumentId !== null && !replaced) throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
  if (replaced && Date.parse(created.effectiveFrom) <= Date.parse(replaced.effectiveFrom)) {
    throw new PlatformPolicyDomainError(
      `The new policy must start after the one it replaces, which started at ${replaced.effectiveFrom}.`,
    );
  }
  if (created.status === "active") {
    const overlap = windows.find((window) => window !== replaced && overlaps(window, created));
    if (overlap) {
      throw new PlatformPolicyDomainError(
        `Active policy document ${overlap.documentId} already covers policy '${definition.policyKey}' for that effective window.`,
      );
    }
  }

  const codec = createPassthroughDomainEventCodec<PolicyDocumentEvent>();
  const input = (
    id: string,
    expectedVersion: AppendToStreamInput["expectedVersion"],
    change: PolicyDocumentCommand | null,
  ): AppendToStreamInput => ({
    streamId: policyDocumentStreamId(id),
    ...(deps.commitSourceContextName ? { wakeSourceContextName: deps.commitSourceContextName } : {}),
    expectedVersion,
    context,
    events: change
      ? decidePolicyDocument(
          change.type === "CreatePolicyDocument"
            ? initialPolicyDocumentState
            : { ...initialPolicyDocumentState, documentId: id, policyKey: definition.policyKey },
          change,
        ).map(codec.encode)
      : [],
  });
  const inputs = [
    input(documentId, "no_stream", command),
    ...windows.map((window) =>
      input(
        window.documentId,
        window.streamVersion,
        window === replaced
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
  ].sort((left, right) => (left.streamId < right.streamId ? -1 : 1));

  try {
    const results = await eventStore.appendToStreams(inputs);
    recordCommittedEvents(
      results.flatMap((result) => result.storedEvents),
      deps.commitSourceContextName,
    );
  } catch (error) {
    if (isPolicyConcurrencyConflict(error)) throw new PlatformPolicyDomainError(POLICY_CHANGED_MESSAGE);
    throw error;
  }
  return { documentId, version: 1 };
}

/** For seeding: another pass may have stored the policy already, which the read model does not show yet. */
export async function createPolicyDocumentUnlessStored<Value>(
  policies: Readonly<{
    createPolicyDocument: <V>(
      definition: PolicyDefinition<V>,
      params: Omit<CreatePolicyDocumentParams<V>, "documentId">,
      context: EventStoreContext,
    ) => Promise<unknown>;
  }>,
  definition: PolicyDefinition<Value>,
  params: Omit<CreatePolicyDocumentParams<Value>, "documentId">,
  context: EventStoreContext,
): Promise<void> {
  try {
    await policies.createPolicyDocument(definition, params, context);
  } catch (error) {
    if (!(error instanceof PlatformPolicyDomainError && error.message === POLICY_CHANGED_MESSAGE)) throw error;
  }
}

type ActivePolicyWindow = Readonly<{
  documentId: string;
  value: unknown;
  effectiveFrom: string;
  effectiveUntil: string | null;
  streamVersion: number;
}>;

/**
 * The policy's active documents, and how many of its recorded revisions were active. That count only grows, and it
 * grows with every document put in force. Both come from one statement, so they describe the same moment.
 */
async function readActivePolicyWindows(
  db: PgQueryable,
  policyKey: string,
): Promise<Readonly<{ activeRevisions: string; windows: readonly ActivePolicyWindow[] }>> {
  const result = await db.query<
    Readonly<{
      active_revisions: string;
      document_id: string | null;
      value: unknown;
      effective_from: string | Date;
      effective_until: string | Date | null;
      stream_version: string;
    }>
  >(
    `SELECT revisions.active_revisions, document.document_id, document.value, document.effective_from,
            document.effective_until, document.stream_version::text
     FROM (
       SELECT count(*)::text AS active_revisions
       FROM platform_policy_document_history
       WHERE policy_key = $1 AND status = 'active'
     ) AS revisions
     LEFT JOIN platform_policy_documents AS document
       ON document.policy_key = $1 AND document.status = 'active'`,
    [policyKey],
  );
  return {
    activeRevisions: result.rows[0]?.active_revisions ?? "0",
    windows: result.rows.flatMap((row) =>
      row.document_id === null
        ? []
        : [
            {
              documentId: row.document_id,
              value: row.value,
              effectiveFrom: new Date(row.effective_from).toISOString(),
              effectiveUntil: row.effective_until === null ? null : new Date(row.effective_until).toISOString(),
              streamVersion: Number(row.stream_version),
            },
          ],
    ),
  };
}

type Window = Readonly<{ effectiveFrom: string; effectiveUntil: string | null }>;

function overlaps(left: Window, right: Window): boolean {
  const end = (window: Window) => (window.effectiveUntil === null ? Infinity : Date.parse(window.effectiveUntil));
  return Date.parse(left.effectiveFrom) < end(right) && Date.parse(right.effectiveFrom) < end(left);
}

/** 26 characters a ULID can hold, so the id reads like any other policy document's. */
function nextDocumentId(policyKey: string, activeRevisions: string): string {
  const digest = createHash("sha256").update(`${policyKey}\n${activeRevisions}`).digest("hex");
  return `pol_0${digest.slice(0, 25).toUpperCase()}`;
}
