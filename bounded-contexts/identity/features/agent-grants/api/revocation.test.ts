import { describe, expect, it } from "vitest";
import {
  adoptedRevocationReason,
  bindingDigest,
  parseRevocationHistory,
  revocationBacklogAge,
  type RevocationBinding,
} from "./revocation";

describe("agent-grant-revocation-status backlog age", () => {
  const now = new Date("2026-10-20T00:10:00.000Z");
  const activatedAt = "2026-10-20T00:00:00.000Z";
  it("ages an admitted operation from its admission, not from activation", () => {
    expect(
      revocationBacklogAge({
        now,
        oldest: { admission: "admitted", recordedAt: "2026-10-20T00:08:00.000Z" },
        activatedAt,
      }),
    ).toEqual({ oldestAgeMs: 120_000, oldestSource: "admission" });
  });
  it("ages a never-adopted backfill row from activation", () => {
    expect(revocationBacklogAge({ now, oldest: { admission: "absent" }, activatedAt })).toEqual({
      oldestAgeMs: 600_000,
      oldestSource: "activation",
    });
  });
  it.each([
    ["an unadmitted row without activation", { admission: "absent" as const }, null],
    ["an invalid owner stream", { admission: "invalid" as const }, activatedAt],
    ["an unreadable instant", { admission: "admitted" as const, recordedAt: "unreadable" }, activatedAt],
  ])("reports %s as unknown instead of a pass", (_name, oldest, activation) => {
    expect(revocationBacklogAge({ now, oldest, activatedAt: activation })).toEqual({
      oldestAgeMs: null,
      oldestSource: "unknown",
    });
  });
  it("reports no age without a nonterminal operation", () => {
    expect(revocationBacklogAge({ now, oldest: null, activatedAt })).toEqual({ oldestAgeMs: null, oldestSource: null });
  });
});

describe("agent-grant-revocation-concurrency-history", () => {
  it("binds every authority field rather than writing by attempt key only", () => {
    const binding: RevocationBinding = {
      attemptId: "eea0342d-079b-460e-9dfe-06c42a0a8a70",
      tenantId: "tenant_a",
      accountId: "account_a",
      grantId: "grant_a",
      userId: "user_a",
      sessionId: "session_a",
      provenance: "session",
      reason: "account_consent_revoked",
      intent: "revoke",
      contractVersion: 1,
    };
    for (const field of ["tenantId", "accountId", "grantId", "userId", "sessionId"] as const)
      expect(bindingDigest({ ...binding, [field]: "changed" })).not.toBe(bindingDigest(binding));
    expect(bindingDigest({ ...binding, provenance: "token" })).not.toBe(bindingDigest(binding));
    expect(bindingDigest({ ...binding, reason: "token_revocation" })).not.toBe(bindingDigest(binding));
    expect(() => bindingDigest({ ...binding, contractVersion: 2 } as unknown as RevocationBinding)).toThrow(
      "revocation_binding_invalid",
    );
    expect(() => bindingDigest({ ...binding, intent: "activate" } as unknown as RevocationBinding)).toThrow(
      "revocation_binding_invalid",
    );
  });
  const owner = {
    operationId: "eea0342d-079b-460e-9dfe-06c42a0a8a70",
    accountId: "account_a",
    grantId: "grant_a",
    revokedAt: "2026-10-12T00:00:00.000Z",
    reason: "account_consent_revoked",
    provenance: "session",
  };
  const history = ["admitted", "identity-terminal", "payments-terminal", "webhook-excluded", "completed"].map(
    (phase, index) => ({
      streamVersion: index + 1,
      eventType: `identity.agent-grant-revocation.${phase}`,
      payload: owner,
    }),
  );
  it("retains every phase rather than treating terminal Identity as completion", () => {
    expect(parseRevocationHistory(history.slice(0, 2), owner)).toMatchObject({
      phase: "identity-terminal",
      version: 2,
    });
    expect(parseRevocationHistory(history, owner)).toMatchObject({ phase: "completed", version: 5 });
  });
  it.each(["duplicate", "missing", "contradictory", "over-limit", "invalid-instant", "unknown-field", "uuid-array"])(
    "fails closed on %s histories",
    (poison) => {
      let events = structuredClone(history);
      if (poison === "duplicate") events[2] = { ...events[1], streamVersion: 3 };
      if (poison === "missing") events.splice(1, 1);
      if (poison === "contradictory") events[2].payload.accountId = "account_b";
      if (poison === "over-limit")
        events = Array.from({ length: 501 }, (_, index) => ({ ...history[0], streamVersion: index + 1 }));
      if (poison === "invalid-instant") events[0].payload.revokedAt = "invalid";
      if (poison === "unknown-field") Object.assign(events[0].payload, { token: "synthetic-secret" });
      if (poison === "uuid-array") Object.assign(events[0].payload, { operationId: [owner.operationId] });
      expect(() => parseRevocationHistory(events, owner)).toThrow("revocation_history_invalid");
    },
  );
  it.each([
    ["no reason", null, null],
    ["an empty reason", "", null],
    ["a blank reason", " \n\t", null],
    ["a recorded reason", "token_revocation", "token_revocation"],
    ["a reason at the limit", "r".repeat(128), "r".repeat(128)],
    ["a reason over the limit", "r".repeat(300), "r".repeat(128)],
    ["a reason cut inside a character pair", `${"r".repeat(127)}\u{1F600}rest`, "r".repeat(127)],
  ])("adopts %s as a reason the history accepts", (_name, recorded, expected) => {
    const reason = adoptedRevocationReason(recorded);
    expect(reason).toBe(expected);
    const adopted = { ...owner, reason, provenance: "adoption" };
    expect(
      parseRevocationHistory(
        [{ streamVersion: 1, eventType: "identity.agent-grant-revocation.admitted", payload: adopted }],
        owner,
      ),
    ).toMatchObject({ phase: "admitted", reason: expected });
  });
  it.each([6, 500, 501])("never trusts a valid prefix of a %s event history", (count) => {
    const events = [
      ...history,
      ...Array.from({ length: count - 5 }, (_, index) => ({ ...history[4], streamVersion: index + 6 })),
    ];
    expect(() => parseRevocationHistory(events, owner)).toThrow("revocation_history_invalid");
  });
});
