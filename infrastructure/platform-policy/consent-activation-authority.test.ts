import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, ReadStreamInput, StoredEvent } from "@chase-sets/event-core/storage";
import { createPolicyCache, type PolicyDocumentCandidate } from "./cache";
import {
  ConsentActivationAuthorityError,
  ConsentActivationHistoryError,
  consentActivationAuthorityStreamId,
  consentActivationGuardAppendInput,
  CONSENT_ACTIVATION_AUTHORITY_STREAM_PREFIX,
  decodeConsentActivationAuthoritySnapshot,
  decideConsentActivationAuthority,
  initialConsentActivationAuthorityState,
  readConsentActivationAuthority,
  type ValidatedConsentActivationAuthoritySnapshot,
  type ValidatedConsentActivationGuard,
} from "./consent-activation-authority";
import { definePolicy, type PolicyDefinition } from "./define-policy";
import { createPolicyRuntime } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_admin" as never,
    forAccountId: "acc_admin" as never,
  },
} satisfies EventStoreContext;

type ConsentValue = Readonly<{ version: string }>;

const consentPolicy: PolicyDefinition<ConsentValue> = definePolicy<ConsentValue>({
  policyKey: "identity.terms-of-service-active-version",
  contextName: "identity",
  schemaSummary: "{ version: string }",
  defaultValue: { version: "v0" },
  decodeValue: (raw) => ({ version: (raw as { version: string }).version }),
});

const otherConsentPolicy: PolicyDefinition<ConsentValue> = definePolicy<ConsentValue>({
  policyKey: "identity.seller-agreement-active-version",
  contextName: "identity",
  schemaSummary: "{ version: string }",
  defaultValue: { version: "v0" },
  decodeValue: (raw) => ({ version: (raw as { version: string }).version }),
});

/** Reads never touch Postgres in this suite; the authority is stream-derived. */
const emptyDb = { query: async () => ({ rows: [], rowCount: 0 }) } as never;

/** A pinned age clock, so an entry a test plants with `cache.set` never expires under it. */
function createPinnedPolicyCache() {
  return createPolicyCache({ now: () => 0 });
}

function createHarness(cache = createPinnedPolicyCache()) {
  const { eventStore } = createInMemoryEventStore();
  const runtime = createPolicyRuntime({ eventStore, db: emptyDb, cache });
  return { eventStore, runtime, cache };
}

async function appendRawAuthorityEvent(
  eventStore: EventStore,
  policyKey: string,
  eventType: string,
  payload: Record<string, unknown>,
) {
  await eventStore.appendToStream({
    streamId: consentActivationAuthorityStreamId(policyKey),
    expectedVersion: "any",
    context,
    events: [{ eventType, payload: payload as never }],
  });
}

function registeredPayload(policyKey: string, overrides: Record<string, unknown> = {}) {
  return {
    policyKey,
    registration: {
      contextName: "identity",
      schemaSummary: "{ version: string }",
      registeredAt: "2026-07-25T00:00:00.000Z",
      ...overrides,
    },
  };
}

function activatedPayload(policyKey: string, version: string, overrides: Record<string, unknown> = {}) {
  return {
    policyKey,
    activation: {
      version,
      documentId: `pol_${version}`,
      activatedAt: "2026-07-25T01:00:00.000Z",
      actorUserId: "usr_admin",
      ...overrides,
    },
  };
}

const canonicalStreamId = consentActivationAuthorityStreamId(consentPolicy.policyKey);

describe("advance-only consent activation", () => {
  it.each([
    [null, "offer-automatic-charge-v1", true],
    [null, "offer-automatic-charge-v01", false],
    [null, "v1", false],
    [null, "offer-automatic-charge-v1-extra", false],
    ["offer-automatic-charge-v9", "offer-automatic-charge-v10", true],
    ["offer-automatic-charge-v3", "offer-automatic-charge-v2", false],
    ["offer-automatic-charge-v3", "offer-automatic-charge-v3", false],
    ["offer-automatic-charge-v9007199254740992", "offer-automatic-charge-v9007199254740993", true],
    ["v1", "offer-automatic-charge-v2", false],
  ] as const)("from %s to %s (advances: %s)", (activeVersion, version, advances) => {
    const decide = () =>
      decideConsentActivationAuthority(
        {
          ...initialConsentActivationAuthorityState,
          policyKey: consentPolicy.policyKey,
          registered: true,
          status: activeVersion === null ? "never-activated" : "active",
          activeVersion,
          activeDocumentId: activeVersion === null ? null : "pol_existing",
        },
        {
          type: "ActivateConsentPolicyVersion",
          policyKey: consentPolicy.policyKey,
          version,
          documentId: "pol_new",
          activatedAt: "2026-07-25T01:00:00.000Z",
          actorUserId: "usr_admin",
          advanceOnly: true,
        },
      );

    if (advances) expect(decide()).toHaveLength(1);
    else expect(decide).toThrow(expect.objectContaining({ code: "version_not_newer" }));
  });
});

function snapshotCandidate(overrides: Record<string, unknown> = {}, guardOverrides: Record<string, unknown> = {}) {
  return {
    policyKey: consentPolicy.policyKey,
    streamId: canonicalStreamId,
    registered: true,
    status: "active",
    isActive: true,
    activeVersion: "v1",
    activeDocumentId: "pol_v1",
    activationCount: 1,
    lastTransitionAt: "2026-07-25T01:00:00.000Z",
    authorityVersion: 2,
    guard: {
      policyKey: consentPolicy.policyKey,
      streamId: canonicalStreamId,
      expectedVersion: 2,
      ...guardOverrides,
    },
    ...overrides,
  };
}

function frozenSnapshotCandidate(
  overrides: Record<string, unknown> = {},
  guardOverrides: Record<string, unknown> = {},
) {
  const candidate = snapshotCandidate(overrides, guardOverrides);
  return Object.freeze({ ...candidate, guard: Object.freeze(candidate.guard) });
}

function decodeError(candidate: unknown, requestedPolicyKey = consentPolicy.policyKey) {
  try {
    decodeConsentActivationAuthoritySnapshot(requestedPolicyKey, candidate);
    throw new Error("Expected snapshot decoder to reject the candidate.");
  } catch (error) {
    return error;
  }
}

function authorityStoredEvent(streamVersion: number): StoredEvent {
  const activationNumber = Math.floor(streamVersion / 2);
  const event =
    streamVersion === 1
      ? {
          eventType: "platform-policy.consent-activation-authority.registered",
          payload: registeredPayload(consentPolicy.policyKey),
        }
      : streamVersion % 2 === 0
        ? {
            eventType: "platform-policy.consent-activation-authority.activated",
            payload: activatedPayload(consentPolicy.policyKey, `v${activationNumber}`),
          }
        : {
            eventType: "platform-policy.consent-activation-authority.deactivated",
            payload: {
              policyKey: consentPolicy.policyKey,
              deactivation: {
                deactivatedVersion: `v${activationNumber}`,
                deactivatedAt: "2026-07-25T02:00:00.000Z",
                actorUserId: "usr_admin",
              },
            },
          };
  return {
    eventId: `evt_authority_${streamVersion}` as never,
    streamId: canonicalStreamId,
    streamVersion,
    globalPosition: String(streamVersion) as never,
    tenantId: "tnt_test" as never,
    eventType: event.eventType,
    payload: event.payload as never,
    metadata: {},
    occurredAt: "2026-07-25T02:00:00.000Z" as never,
    recordedAt: "2026-07-25T02:00:00.000Z" as never,
    performedByUserId: "usr_admin" as never,
    forAccountId: "acc_admin" as never,
  };
}

function createAuthorityHistoryReader(eventCount: number) {
  const reads: ReadStreamInput[] = [];
  const eventStore: EventStore = {
    appendToStream: async () => {
      throw new Error("Authority history reader is read-only.");
    },
    readStream: async (input: ReadStreamInput) => {
      reads.push(input);
      const first = input.fromVersion ?? 1;
      const last = Math.min(eventCount, first + (input.limit ?? 500) - 1);
      return first > last
        ? []
        : Array.from({ length: last - first + 1 }, (_, index) => authorityStoredEvent(first + index));
    },
    readAll: async () => [],
  };
  return { eventStore, reads };
}

describe("canonical Consent Activation Authority snapshot decoder", () => {
  const lifecycle = [
    {
      name: "unregistered and never activated",
      candidate: frozenSnapshotCandidate(
        {
          registered: false,
          status: "never-activated",
          isActive: false,
          activeVersion: null,
          activeDocumentId: null,
          activationCount: 0,
          lastTransitionAt: null,
          authorityVersion: 0,
        },
        { expectedVersion: "no_stream" },
      ),
    },
    {
      name: "registered and never activated",
      candidate: frozenSnapshotCandidate(
        {
          status: "never-activated",
          isActive: false,
          activeVersion: null,
          activeDocumentId: null,
          activationCount: 0,
          lastTransitionAt: "2026-07-25T00:00:00.000Z",
          authorityVersion: 1,
        },
        { expectedVersion: 1 },
      ),
    },
    {
      name: "initial activation",
      candidate: frozenSnapshotCandidate(),
    },
    {
      name: "active replacement",
      candidate: frozenSnapshotCandidate(
        {
          activeVersion: "v2",
          activeDocumentId: "pol_v2",
          activationCount: 2,
          authorityVersion: 3,
        },
        { expectedVersion: 3 },
      ),
    },
    {
      name: "inactive",
      candidate: frozenSnapshotCandidate(
        {
          status: "inactive",
          isActive: false,
          activeVersion: null,
          activeDocumentId: null,
          authorityVersion: 3,
        },
        { expectedVersion: 3 },
      ),
    },
    {
      name: "reactivated",
      candidate: frozenSnapshotCandidate(
        {
          activeVersion: "v2",
          activeDocumentId: "pol_v2",
          activationCount: 2,
          authorityVersion: 4,
        },
        { expectedVersion: 4 },
      ),
    },
  ] as const;

  it.each(lifecycle)("accepts the $name lifecycle state", ({ candidate }) => {
    const decoded = decodeConsentActivationAuthoritySnapshot(consentPolicy.policyKey, candidate);

    expect(decoded).toEqual(candidate);
    expect(Object.isFrozen(decoded)).toBe(true);
    expect(Object.isFrozen(decoded.guard)).toBe(true);
  });

  it.each(lifecycle)("rejects revision 10,000 for the $name lifecycle state", ({ candidate }) => {
    expect(decodeError({ ...candidate, authorityVersion: 10_000 })).toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "snapshot_revision_mismatch",
    });
  });

  const active = frozenSnapshotCandidate();
  const registeredNever = lifecycle[1].candidate;
  const inactive = lifecycle[4].candidate;
  const unregisteredNever = lifecycle[0].candidate;

  const oneFieldMutants = (
    [
      {
        name: "requested policy key mismatch",
        candidate: { ...active, policyKey: otherConsentPolicy.policyKey },
        code: "snapshot_policy_key_mismatch",
      },
      {
        name: "noncanonical policy key",
        candidate: { ...active, policyKey: "NotACanonicalKey" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "overlong policy key",
        candidate: { ...active, policyKey: `identity.${"p".repeat(120)}` },
        code: "invalid_snapshot_shape",
      },
      {
        name: "noncanonical snapshot stream",
        candidate: { ...active, streamId: "platform-policy.consent-activation-authority-unrelated.policy" },
        code: "snapshot_stream_id_mismatch",
      },
      {
        name: "guard policy key mismatch",
        candidate: { ...active, guard: { ...active.guard, policyKey: otherConsentPolicy.policyKey } },
        code: "snapshot_guard_mismatch",
      },
      {
        name: "guard stream mismatch",
        candidate: { ...active, guard: { ...active.guard, streamId: "unrelated.guard-stream" } },
        code: "snapshot_stream_id_mismatch",
      },
      {
        name: "guard revision mismatch",
        candidate: { ...active, guard: { ...active.guard, expectedVersion: 1 } },
        code: "snapshot_guard_mismatch",
      },
      {
        name: "unbounded any guard",
        candidate: { ...active, guard: { ...active.guard, expectedVersion: "any" } },
        code: "snapshot_guard_mismatch",
      },
      {
        name: "nonzero no_stream guard",
        candidate: { ...registeredNever, guard: { ...registeredNever.guard, expectedVersion: "no_stream" } },
        code: "snapshot_guard_mismatch",
      },
      {
        name: "registered-never revision two",
        candidate: { ...registeredNever, authorityVersion: 2 },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "active count one revision three",
        candidate: { ...active, authorityVersion: 3 },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "inactive count one revision four",
        candidate: { ...inactive, authorityVersion: 4 },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "revision ten thousand",
        candidate: { ...active, authorityVersion: 10_000 },
        code: "snapshot_revision_mismatch",
      },
      {
        name: "negative revision",
        candidate: { ...active, authorityVersion: -1 },
        code: "snapshot_revision_mismatch",
      },
      {
        name: "unregistered record marked registered",
        candidate: { ...unregisteredNever, registered: true },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "active record marked inactive",
        candidate: { ...active, status: "inactive" },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "active status without isActive",
        candidate: { ...active, isActive: false },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "active record missing its version",
        candidate: { ...active, activeVersion: null },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "active record missing its document",
        candidate: { ...active, activeDocumentId: null },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "inactive record retaining an active version",
        candidate: { ...inactive, activeVersion: "v1" },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "never-activated record retaining an active document",
        candidate: { ...registeredNever, activeDocumentId: "pol_v1" },
        code: "snapshot_lifecycle_mismatch",
      },
      {
        name: "negative activation count",
        candidate: { ...active, activationCount: -1 },
        code: "invalid_snapshot_shape",
      },
      {
        name: "date-only transition instant",
        candidate: { ...active, lastTransitionAt: "2026-07-25" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "zoneless transition instant",
        candidate: { ...active, lastTransitionAt: "2026-07-25T01:00:00.000" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "below-range transition instant",
        candidate: { ...active, lastTransitionAt: "2019-12-31T23:59:59.999Z" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "out-of-range transition instant",
        candidate: { ...active, lastTransitionAt: "2200-01-01T00:00:00.000Z" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "unsupported version token",
        candidate: { ...active, activeVersion: "not a version" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "overlong version token",
        candidate: { ...active, activeVersion: `v${"1".repeat(64)}` },
        code: "invalid_snapshot_shape",
      },
      {
        name: "unsupported document token",
        candidate: { ...active, activeDocumentId: "not a document" },
        code: "invalid_snapshot_shape",
      },
      {
        name: "overlong document token",
        candidate: { ...active, activeDocumentId: `p${"1".repeat(64)}` },
        code: "invalid_snapshot_shape",
      },
      {
        name: "top-level unknown field",
        candidate: { ...active, unexpected: true },
        code: "invalid_snapshot_shape",
      },
      {
        name: "nested guard unknown field",
        candidate: { ...active, guard: { ...active.guard, unexpected: true } },
        code: "invalid_snapshot_shape",
      },
    ] as const
  ).map((mutant) => ({
    ...mutant,
    candidate: Object.freeze({
      ...mutant.candidate,
      guard: Object.freeze(mutant.candidate.guard),
    }),
  }));

  it.each(oneFieldMutants)(
    "rejects the one-field $name mutant while every non-governing field stays frozen",
    ({ candidate, code }) => {
      expect(decodeError(candidate)).toMatchObject({
        name: "ConsentActivationAuthorityError",
        code,
      });
    },
  );

  it.each([
    {
      name: "symbol-keyed root field",
      candidate: { ...active, [Symbol("unexpected")]: true },
    },
    {
      name: "accessor-backed nested field",
      candidate: {
        ...active,
        guard: Object.defineProperty({ ...active.guard }, "expectedVersion", {
          enumerable: true,
          get: () => 2,
        }),
      },
    },
    {
      name: "non-plain root object",
      candidate: Object.assign(new (class Snapshot {})(), active),
    },
    {
      name: "unreadable proxy",
      candidate: new Proxy(active, {
        ownKeys: () => {
          throw new Error("unreadable");
        },
      }),
    },
  ])("rejects a $name as a non-closed snapshot", ({ candidate }) => {
    expect(decodeError(candidate)).toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "invalid_snapshot_shape",
    });
  });

  it("rejects the exact F4 contradictory snapshot instead of reporting it active or returning its guard", () => {
    const f4 = frozenSnapshotCandidate(
      {
        registered: false,
        status: "inactive",
        isActive: true,
        activeVersion: "v1",
        activeDocumentId: "pol_v1",
        activationCount: 1,
        lastTransitionAt: "2026-07-25T01:00:00.000Z",
        authorityVersion: 7,
      },
      { streamId: "unrelated.guard-stream", expectedVersion: "no_stream" },
    );

    expect(decodeError(f4)).toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "snapshot_stream_id_mismatch",
    });
    expect(() => consentActivationGuardAppendInput(f4.guard as never, context)).toThrowError(
      expect.objectContaining({ code: "unvalidated_activation_guard" }),
    );
  });

  it("accepts revision 9,999 and rejects 10,000 at the decoder boundary", () => {
    const version9999 = frozenSnapshotCandidate(
      {
        activationCount: 9_998,
        authorityVersion: 9_999,
      },
      { expectedVersion: 9_999 },
    );

    expect(decodeConsentActivationAuthoritySnapshot(consentPolicy.policyKey, version9999).authorityVersion).toBe(9_999);
    expect(decodeError({ ...version9999, authorityVersion: 10_000 })).toMatchObject({
      code: "snapshot_revision_mismatch",
    });
  });

  it("accepts both bounds for timezone-bearing UTC instants", () => {
    const minimum = decodeConsentActivationAuthoritySnapshot(
      consentPolicy.policyKey,
      frozenSnapshotCandidate({ lastTransitionAt: "2020-01-01T00:00:00.000Z" }),
    );
    const finalSupportedMillisecond = decodeConsentActivationAuthoritySnapshot(
      consentPolicy.policyKey,
      frozenSnapshotCandidate({ lastTransitionAt: "2199-12-31T23:59:59.999Z" }),
    );
    expect(minimum.lastTransitionAt).toBe("2020-01-01T00:00:00.000Z");
    expect(finalSupportedMillisecond.lastTransitionAt).toBe("2199-12-31T23:59:59.999Z");
  });

  it("lets the guard helper render only decoder-minted guards", () => {
    const decoded = decodeConsentActivationAuthoritySnapshot(consentPolicy.policyKey, active);
    expect(consentActivationGuardAppendInput(decoded.guard, context)).toMatchObject({
      streamId: canonicalStreamId,
      expectedVersion: 2,
      events: [],
    });

    const clonedRawGuard = { ...decoded.guard };
    expect(() => consentActivationGuardAppendInput(clonedRawGuard as never, context)).toThrowError(
      expect.objectContaining({ code: "unvalidated_activation_guard" }),
    );
    const structurallyForgedGuard = {
      policyKey: consentPolicy.policyKey,
      streamId: canonicalStreamId,
      expectedVersion: 2,
    };

    if (false) {
      // Compile-time negative fixture: an ordinary structural guard cannot enter the public helper.
      // @ts-expect-error The canonical decoder's private brand is required.
      consentActivationGuardAppendInput(structurallyForgedGuard, context);

      // Compile-time negative fixture: public readers cannot return an unvalidated structural snapshot.
      // @ts-expect-error The canonical decoder's private snapshot brand is required.
      const unvalidatedSnapshot: ValidatedConsentActivationAuthoritySnapshot = active;
      expect(unvalidatedSnapshot).toBeUndefined();

      // Compile-time negative fixture: a spread copy with a changed field loses guard provenance.
      // @ts-expect-error The canonical decoder's private brand does not survive a spread copy.
      const changedGuard: ValidatedConsentActivationGuard = { ...decoded.guard, expectedVersion: 999 };
      expect(changedGuard).toBeUndefined();

      // Compile-time negative fixture: a spread copy with a changed field loses snapshot provenance.
      // @ts-expect-error The canonical decoder's private snapshot brand does not survive a spread copy.
      const changedSnapshot: ValidatedConsentActivationAuthoritySnapshot = { ...decoded, isActive: false };
      expect(changedSnapshot).toBeUndefined();
    }
  });

  it("re-mints a validated guard after an unknown snapshot crosses a serialization boundary", () => {
    const serialized = JSON.parse(
      JSON.stringify(decodeConsentActivationAuthoritySnapshot(consentPolicy.policyKey, active)),
    ) as unknown;
    const redecoded = decodeConsentActivationAuthoritySnapshot(consentPolicy.policyKey, serialized);

    expect(consentActivationGuardAppendInput(redecoded.guard, context)).toMatchObject({
      streamId: canonicalStreamId,
      expectedVersion: 2,
    });
  });
});

describe("complete Consent Activation Authority history", () => {
  it("issue-6299-acceptance-control accepts 9,999 events with the final authority version", async () => {
    const { eventStore, reads } = createAuthorityHistoryReader(9_999);

    const snapshot = await readConsentActivationAuthority(eventStore, consentPolicy.policyKey);

    expect(snapshot).toMatchObject({
      status: "inactive",
      authorityVersion: 9_999,
      guard: { expectedVersion: 9_999 },
    });
    expect(reads.at(-1)?.fromVersion).toBe(9_501);
  });

  it("issue-6299-acceptance-control rejects a 10,000th event with the existing fail-closed error", async () => {
    const { eventStore, reads } = createAuthorityHistoryReader(10_000);

    await expect(readConsentActivationAuthority(eventStore, consentPolicy.policyKey)).rejects.toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "history_too_long",
      message: `Consent activation authority stream '${canonicalStreamId}' exceeded 10000 events.`,
    });
    expect(reads.at(-1)?.fromVersion).toBe(9_501);
  });
});

describe("consent activation authority identity", () => {
  it("resolves a guardable inactive authority for a never-activated policy key", async () => {
    const { runtime } = createHarness();

    const snapshot = await runtime.consentActivation.read(consentPolicy.policyKey);

    // The identity is derived from the policy key alone -- no document id
    // participates, which is what makes it valid before first activation.
    expect(snapshot.streamId).toBe(`${CONSENT_ACTIVATION_AUTHORITY_STREAM_PREFIX}${consentPolicy.policyKey}`);
    expect(snapshot.streamId).toBe(consentActivationAuthorityStreamId(consentPolicy.policyKey));
    expect(snapshot.guard.streamId).toBe(snapshot.streamId);
    expect(snapshot.status).toBe("never-activated");
    expect(snapshot.isActive).toBe(false);
    expect(snapshot.registered).toBe(false);
    expect(snapshot.activeVersion).toBeNull();
    expect(snapshot.activeDocumentId).toBeNull();
    // The zero-event guard form: an unactivated key is a value with an
    // identity, not a missing row.
    expect(snapshot.authorityVersion).toBe(0);
    expect(snapshot.guard.expectedVersion).toBe("no_stream");
  });

  it("derives distinct stream identities per policy key without any document id", async () => {
    const { runtime } = createHarness();

    const first = await runtime.consentActivation.read(consentPolicy.policyKey);
    const second = await runtime.consentActivation.read(otherConsentPolicy.policyKey);

    expect(first.streamId).not.toBe(second.streamId);
    expect(first.streamId.startsWith(CONSENT_ACTIVATION_AUTHORITY_STREAM_PREFIX)).toBe(true);
    expect(second.streamId.startsWith(CONSENT_ACTIVATION_AUTHORITY_STREAM_PREFIX)).toBe(true);
  });

  it("rejects a policy key that is not a well-formed dotted key", async () => {
    const { runtime } = createHarness();

    await expect(runtime.consentActivation.read("NotAPolicyKey")).rejects.toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "invalid_policy_key",
    });
  });
});

describe("consent-capable registration is not activation", () => {
  it("registering a consent-capable key does not activate it", async () => {
    const { runtime } = createHarness();

    // The real no-options entry point: a definition and a context, nothing else.
    const snapshot = await runtime.consentActivation.register(consentPolicy, context);

    expect(snapshot.registered).toBe(true);
    expect(snapshot.status).toBe("never-activated");
    expect(snapshot.isActive).toBe(false);
    expect(snapshot.activeVersion).toBeNull();
    expect(snapshot.activationCount).toBe(0);
    // The container now exists and holds one event, and the key still reads
    // as not activated: presence is not completeness.
    expect(snapshot.authorityVersion).toBe(1);
    expect(snapshot.guard.expectedVersion).toBe(1);
  });

  it("an explicit activation does activate it", async () => {
    const { runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);

    const snapshot = await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_terms", actorUserId: "usr_admin", activatedAt: "2026-07-25T01:00:00.000Z" },
      context,
    );

    expect(snapshot.status).toBe("active");
    expect(snapshot.isActive).toBe(true);
    expect(snapshot.activeVersion).toBe("v1");
    expect(snapshot.activeDocumentId).toBe("pol_terms");
    expect(snapshot.activationCount).toBe(1);
  });

  it("refuses to activate a key that was never registered as consent-capable", async () => {
    const { runtime } = createHarness();

    await expect(
      runtime.consentActivation.activate(
        consentPolicy,
        { version: "v1", documentId: "pol_terms", actorUserId: "usr_admin" },
        context,
      ),
    ).rejects.toMatchObject({ name: "ConsentActivationAuthorityError", code: "not_registered" });
  });

  it("registering one consent-capable key leaves every other key inactive", async () => {
    const { runtime } = createHarness();

    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_terms", actorUserId: "usr_admin" },
      context,
    );
    await runtime.consentActivation.register(otherConsentPolicy, context);

    const other = await runtime.consentActivation.read(otherConsentPolicy.policyKey);
    expect(other.registered).toBe(true);
    expect(other.status).toBe("never-activated");
    expect(other.isActive).toBe(false);
  });
});

describe("presence is not completeness", () => {
  const fixtures = [
    {
      name: "empty",
      seed: async () => undefined,
      expected: { registered: false, status: "never-activated" as const, authorityVersion: 0 },
    },
    {
      name: "partial",
      seed: async (harness: Awaited<ReturnType<typeof createHarness>>) => {
        await harness.runtime.consentActivation.register(consentPolicy, context);
      },
      expected: { registered: true, status: "never-activated" as const, authorityVersion: 1 },
    },
    {
      name: "draft",
      seed: async (harness: Awaited<ReturnType<typeof createHarness>>) => {
        await harness.runtime.consentActivation.register(consentPolicy, context);
        // A draft policy document exists for the key. A document is the value;
        // it is never the activation.
        harness.cache.set(consentPolicy.policyKey, []);
      },
      expected: { registered: true, status: "never-activated" as const, authorityVersion: 1 },
    },
    {
      name: "activated-then-deactivated",
      seed: async (harness: Awaited<ReturnType<typeof createHarness>>) => {
        await harness.runtime.consentActivation.register(consentPolicy, context);
        await harness.runtime.consentActivation.activate(
          consentPolicy,
          { version: "v1", documentId: "pol_terms", actorUserId: "usr_admin" },
          context,
        );
        await harness.runtime.consentActivation.deactivate(consentPolicy, { actorUserId: "usr_admin" }, context);
      },
      expected: { registered: true, status: "inactive" as const, authorityVersion: 3 },
    },
  ];

  it.each(fixtures)("reads $name authority contents as not activated", async ({ seed, expected }) => {
    const harness = createHarness();
    await seed(harness);

    const snapshot = await harness.runtime.consentActivation.read(consentPolicy.policyKey);

    expect(snapshot.registered).toBe(expected.registered);
    expect(snapshot.status).toBe(expected.status);
    expect(snapshot.isActive).toBe(false);
    expect(snapshot.activeVersion).toBeNull();
    expect(snapshot.authorityVersion).toBe(expected.authorityVersion);
  });

  it("distinguishes a deactivated key from a never-activated one", async () => {
    const { runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_terms", actorUserId: "usr_admin" },
      context,
    );
    await runtime.consentActivation.deactivate(consentPolicy, { actorUserId: "usr_admin" }, context);

    const snapshot = await runtime.consentActivation.read(consentPolicy.policyKey);

    expect(snapshot.status).toBe("inactive");
    expect(snapshot.status).not.toBe("never-activated");
    // A deactivated key was activated once, which a never-activated key was not.
    expect(snapshot.activationCount).toBe(1);
  });

  it("reconciles a repeated registration with matching metadata instead of skipping it", async () => {
    const { runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);

    const snapshot = await runtime.consentActivation.register(consentPolicy, context);

    expect(snapshot.registered).toBe(true);
    expect(snapshot.status).toBe("never-activated");
    // Converged rather than appended a second registration.
    expect(snapshot.authorityVersion).toBe(1);
  });

  it("fails closed on a repeated registration with conflicting metadata", async () => {
    const { runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);

    const conflicting = definePolicy<ConsentValue>({
      policyKey: consentPolicy.policyKey,
      contextName: "marketplace",
      schemaSummary: "{ version: string }",
      defaultValue: { version: "v0" },
      decodeValue: (raw) => ({ version: (raw as { version: string }).version }),
    });

    await expect(runtime.consentActivation.register(conflicting, context)).rejects.toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "registration_conflict",
    });
  });
});

describe("guardable transitions", () => {
  const transitions = [
    {
      name: "first-activate",
      seed: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.register(consentPolicy, context);
      },
      apply: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.activate(
          consentPolicy,
          { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
          context,
        );
      },
    },
    {
      name: "replace",
      seed: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.register(consentPolicy, context);
        await runtime.consentActivation.activate(
          consentPolicy,
          { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
          context,
        );
      },
      apply: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.activate(
          consentPolicy,
          { version: "v2", documentId: "pol_v2", actorUserId: "usr_admin" },
          context,
        );
      },
    },
    {
      name: "deactivate",
      seed: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.register(consentPolicy, context);
        await runtime.consentActivation.activate(
          consentPolicy,
          { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
          context,
        );
      },
      apply: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.deactivate(consentPolicy, { actorUserId: "usr_admin" }, context);
      },
    },
    {
      name: "re-activate",
      seed: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.register(consentPolicy, context);
        await runtime.consentActivation.activate(
          consentPolicy,
          { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
          context,
        );
        await runtime.consentActivation.deactivate(consentPolicy, { actorUserId: "usr_admin" }, context);
      },
      apply: async (runtime: ReturnType<typeof createPolicyRuntime>) => {
        await runtime.consentActivation.activate(
          consentPolicy,
          { version: "v2", documentId: "pol_v2", actorUserId: "usr_admin" },
          context,
        );
      },
    },
  ];

  it.each(transitions)("a guard minted before $name rejects afterwards", async ({ seed, apply }) => {
    const { eventStore, runtime } = createHarness();
    await seed(runtime);

    const before = await runtime.consentActivation.read(consentPolicy.policyKey);
    await apply(runtime);
    const after = await runtime.consentActivation.read(consentPolicy.policyKey);

    expect(after.guard.expectedVersion).not.toBe(before.guard.expectedVersion);

    const appendToStreams = eventStore.appendToStreams!;
    await expect(
      appendToStreams([
        {
          streamId: "identity.consent-cns_probe",
          expectedVersion: "no_stream",
          context,
          events: [{ eventType: "identity.consent.recorded", payload: { consentId: "cns_probe" } }],
        },
        runtime.consentActivation.guardAppendInput(before.guard, context),
      ]),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });

    // Nothing was written to any stream in the rejected transaction.
    expect(await eventStore.readStream({ streamId: "identity.consent-cns_probe" })).toHaveLength(0);
    const authorityEvents = await eventStore.readStream({ streamId: after.streamId });
    expect(authorityEvents).toHaveLength(after.authorityVersion);
  });

  it("commits a guarded append while the authority is unchanged", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
      context,
    );

    const snapshot = await runtime.consentActivation.read(consentPolicy.policyKey);
    const appendToStreams = eventStore.appendToStreams!;

    await appendToStreams([
      {
        streamId: "identity.consent-cns_ok",
        expectedVersion: "no_stream",
        context,
        events: [
          {
            eventType: "identity.consent.recorded",
            payload: { consentId: "cns_ok", policyVersion: snapshot.activeVersion },
          },
        ],
      },
      runtime.consentActivation.guardAppendInput(snapshot.guard, context),
    ]);

    expect(await eventStore.readStream({ streamId: "identity.consent-cns_ok" })).toHaveLength(1);
    // The guard contributes no history to the authority stream.
    expect(await eventStore.readStream({ streamId: snapshot.streamId })).toHaveLength(snapshot.authorityVersion);
  });

  it("rejects a never-activated guard once the key is first activated", async () => {
    const { eventStore, runtime } = createHarness();

    const before = await runtime.consentActivation.read(consentPolicy.policyKey);
    expect(before.guard.expectedVersion).toBe("no_stream");

    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
      context,
    );

    const appendToStreams = eventStore.appendToStreams!;
    await expect(
      appendToStreams([
        {
          streamId: "identity.account-acc_probe",
          expectedVersion: "no_stream",
          context,
          events: [{ eventType: "identity.account.created", payload: { accountId: "acc_probe" } }],
        },
        runtime.consentActivation.guardAppendInput(before.guard, context),
      ]),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });

    expect(await eventStore.readStream({ streamId: "identity.account-acc_probe" })).toHaveLength(0);
  });
});

describe("one authoritative read", () => {
  it("never pairs a cached policy value with an independently read authority revision", async () => {
    const cache = createPinnedPolicyCache();
    const { runtime } = createHarness(cache);

    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
      context,
    );

    // Warm the resolver cache with the stale v1 candidate, then advance the
    // authority to v2 without touching the cache -- the exact disagreement
    // shape that recorded a stale v1 against authority revision 2.
    const staleCandidate: PolicyDocumentCandidate = {
      documentId: "pol_v1",
      value: { version: "v1" },
      effectiveFrom: "2026-07-01T00:00:00.000Z",
      effectiveUntil: null,
    };
    cache.set(consentPolicy.policyKey, [staleCandidate]);

    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v2", documentId: "pol_v2", actorUserId: "usr_admin" },
      context,
    );

    const resolved = await runtime.resolvePolicy(consentPolicy);
    const snapshot = await runtime.consentActivation.read(consentPolicy.policyKey);

    // The cache is still stale, and that is fine: it carries the policy VALUE.
    expect(resolved.value.version).toBe("v1");
    expect(resolved.documentId).toBe("pol_v1");

    // The authority's version and its guard come from the same replay, so the
    // stale value can never be handed out with the newer revision.
    expect(snapshot.activeVersion).toBe("v2");
    expect(snapshot.activeDocumentId).toBe("pol_v2");
    expect(snapshot.guard.expectedVersion).toBe(snapshot.authorityVersion);
    expect(snapshot.authorityVersion).toBe(3);

    // A resolved policy exposes no guard or revision token, so no caller can
    // assemble the stale pairing from the public surface.
    expect(Object.keys(resolved)).not.toContain("guard");
    expect(Object.keys(resolved)).not.toContain("expectedVersion");
    expect(Object.keys(resolved)).not.toContain("authorityVersion");
  });

  it("mints the guard from the same replay that produced the state", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);

    const snapshot = await runtime.consentActivation.read(consentPolicy.policyKey);
    const streamEvents = await eventStore.readStream({ streamId: snapshot.streamId });

    expect(snapshot.authorityVersion).toBe(streamEvents.length);
    expect(snapshot.guard.expectedVersion).toBe(streamEvents.length);
  });
});

describe("poisoned authority history", () => {
  it("rejects an unknown event type on the authority stream", async () => {
    const { eventStore, runtime } = createHarness();
    await appendRawAuthorityEvent(eventStore, consentPolicy.policyKey, "platform-policy.document.created", {
      documentId: "pol_v1",
    });

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "unknown_event_type",
    });
  });

  it("rejects an event whose policy key does not match its stream", async () => {
    const { eventStore, runtime } = createHarness();
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.registered",
      registeredPayload(otherConsentPolicy.policyKey),
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "policy_key_mismatch",
    });
  });

  it("rejects an activation recorded before registration", async () => {
    const { eventStore, runtime } = createHarness();
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.activated",
      activatedPayload(consentPolicy.policyKey, "v1"),
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "not_registered",
    });
  });

  it("rejects a deactivation of a version that was not active", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
      context,
    );
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.deactivated",
      {
        policyKey: consentPolicy.policyKey,
        deactivation: {
          deactivatedVersion: "v9",
          deactivatedAt: "2026-07-25T02:00:00.000Z",
          actorUserId: "usr_admin",
        },
      },
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });

  it("rejects a repeated activation that should have been a replacement", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
      context,
    );
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.activated",
      activatedPayload(consentPolicy.policyKey, "v2"),
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });

  it("rejects a replacement of a version that was not active", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await runtime.consentActivation.activate(
      consentPolicy,
      { version: "v1", documentId: "pol_v1", actorUserId: "usr_admin" },
      context,
    );
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.replaced",
      { ...activatedPayload(consentPolicy.policyKey, "v3"), previousVersion: "v2" },
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });

  it("rejects a byte-identical repeated registration because no canonical runtime command can emit it", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.registered",
      registeredPayload(consentPolicy.policyKey),
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "snapshot_lifecycle_mismatch",
    });
  });

  it("refuses a command against a stream whose history belongs to another policy key", async () => {
    const { eventStore, runtime } = createHarness();
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.registered",
      registeredPayload(otherConsentPolicy.policyKey),
    );

    // The command path rehydrates the same poisoned history the read does, so
    // it must reject rather than converge against the wrong aggregate.
    await expect(runtime.consentActivation.register(consentPolicy, context)).rejects.toMatchObject({
      name: "ConsentActivationAuthorityError",
      code: "policy_key_mismatch",
    });
  });

  describe("under a command", () => {
    const activated = "platform-policy.consent-activation-authority.activated";
    const key = consentPolicy.policyKey;
    const remove = (runtime: ReturnType<typeof createPolicyRuntime>) =>
      runtime.consentActivation.deactivate(consentPolicy, { actorUserId: "usr_admin" }, context);
    const activate = (runtime: ReturnType<typeof createPolicyRuntime>, version: string) =>
      runtime.consentActivation.activate(
        consentPolicy,
        { version, documentId: `pol_${version}`, actorUserId: "usr_admin" },
        context,
      );

    it.each([
      ["an event of another key", activatedPayload(otherConsentPolicy.policyKey, "v1"), "policy_key_mismatch"],
      ["a field too many", { ...activatedPayload(key, "v1"), extra: 1 }, "invalid_activation_envelope"],
      ["no document", activatedPayload(key, "v1", { documentId: null }), "invalid_activation_envelope"],
      ["a time that is none", activatedPayload(key, "v1", { activatedAt: "soon" }), "invalid_activation_envelope"],
    ])("stores nothing after a stored activation with %s", async (_name, payload, code) => {
      const { eventStore, runtime } = createHarness();
      const { streamId } = await runtime.consentActivation.register(consentPolicy, context);
      await appendRawAuthorityEvent(eventStore, key, activated, payload);
      const stored = await eventStore.readStream({ streamId });

      for (const change of [
        () => runtime.consentActivation.register(consentPolicy, context),
        () => activate(runtime, "v2"),
        () => remove(runtime),
      ]) {
        const error = await change().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ConsentActivationHistoryError);
        expect(error).toMatchObject({ code });
      }
      expect(await eventStore.readStream({ streamId })).toEqual(stored);
    });

    it("tells a command refused on a good history from a history it could not read", async () => {
      const { runtime } = createHarness();
      await runtime.consentActivation.register(consentPolicy, context);
      const error = await remove(runtime).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "invalid_transition" });
      expect(error).not.toBeInstanceOf(ConsentActivationHistoryError);
    });

    it("stores nothing when the history grew after it was checked", async () => {
      const { eventStore, runtime } = createHarness();
      const { streamId } = await runtime.consentActivation.register(consentPolicy, context);
      await activate(runtime, "v1");
      let checked = false;
      const raced = createPolicyRuntime({
        db: emptyDb,
        eventStore: {
          ...eventStore,
          readStream: async (input) => {
            const events = await eventStore.readStream(input);
            if (!checked) {
              checked = true;
              await appendRawAuthorityEvent(eventStore, key, "platform-policy.consent-activation-authority.replaced", {
                ...activatedPayload(key, "v2"),
                previousVersion: "v1",
                extra: 1,
              });
            }
            return events;
          },
        },
      });

      await expect(remove(raced)).rejects.toMatchObject({ code: "concurrency_conflict" });
      expect(await eventStore.readStream({ streamId })).toHaveLength(3);
    });
  });

  it("rejects a repeated registration whose metadata contradicts the recorded one", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.registered",
      registeredPayload(consentPolicy.policyKey, { contextName: "marketplace" }),
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toMatchObject({
      code: "registration_conflict",
    });
  });
});

describe("activation envelope validation", () => {
  const malformed = [
    {
      name: "nested-unknown",
      payload: () => activatedPayload(consentPolicy.policyKey, "v1", { unexpectedField: "x" }),
    },
    {
      name: "top-level-unknown",
      payload: () => ({ ...activatedPayload(consentPolicy.policyKey, "v1"), extra: "x" }),
    },
    {
      name: "date-only-instant",
      payload: () => activatedPayload(consentPolicy.policyKey, "v1", { activatedAt: "2026-07-25" }),
    },
    {
      name: "zoneless-instant",
      payload: () => activatedPayload(consentPolicy.policyKey, "v1", { activatedAt: "2026-07-25T01:00:00.000" }),
    },
    {
      name: "out-of-range-instant",
      payload: () => activatedPayload(consentPolicy.policyKey, "v1", { activatedAt: "1970-01-01T00:00:00.000Z" }),
    },
    {
      name: "over-long-version",
      payload: () => activatedPayload(consentPolicy.policyKey, "v".repeat(65)),
    },
    {
      name: "non-string-version",
      payload: () => activatedPayload(consentPolicy.policyKey, "v1", { version: 1 }),
    },
    {
      name: "nested-object-where-token-expected",
      payload: () => activatedPayload(consentPolicy.policyKey, "v1", { documentId: { id: "pol_v1" } }),
    },
    {
      name: "missing-activation-record",
      payload: () => ({ policyKey: consentPolicy.policyKey }),
    },
    {
      name: "array-activation-record",
      payload: () => ({ policyKey: consentPolicy.policyKey, activation: [] }),
    },
  ];

  it.each(malformed)("rejects a $name activation envelope with an explicit error", async ({ payload }) => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.activated",
      payload() as Record<string, unknown>,
    );

    const error = await runtime.consentActivation.read(consentPolicy.policyKey).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConsentActivationAuthorityError);
    expect((error as ConsentActivationAuthorityError).code).toBe("invalid_activation_envelope");
  });

  it("rejects a malformed envelope rather than inventing a fallback activation", async () => {
    const { eventStore, runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);
    await appendRawAuthorityEvent(
      eventStore,
      consentPolicy.policyKey,
      "platform-policy.consent-activation-authority.activated",
      activatedPayload(consentPolicy.policyKey, "v1", { activatedAt: "2026-07-25" }),
    );

    await expect(runtime.consentActivation.read(consentPolicy.policyKey)).rejects.toThrow(
      ConsentActivationAuthorityError,
    );
  });

  it("refuses to activate with a malformed version through the command path", async () => {
    const { runtime } = createHarness();
    await runtime.consentActivation.register(consentPolicy, context);

    await expect(
      runtime.consentActivation.activate(
        consentPolicy,
        { version: "not a version", documentId: "pol_v1", actorUserId: "usr_admin" },
        context,
      ),
    ).rejects.toMatchObject({ code: "invalid_activation_envelope" });
  });
});
