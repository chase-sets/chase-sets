import { countCaptureSessionOwner, createCountCaptureLifecycle } from "./count-capture-lifecycle";
import { captureCountsFixture } from "../tests/count-capture-counts-fixture";
import { captureNow } from "../tests/count-capture-planner-fixture";
import { captureActor, captureAuthority, captureSession } from "../tests/count-capture-session-fixture";
import { CountCaptureStopped } from "../../source-observations/api/providers/count-capture-transport";

const seal = { dispatchId: "synthetic-dispatch", runnerRunId: "300", runnerRunAttempt: 1 };

const closeModes = ["full", "mixed", "reused", "early", "no-effects", "unknown-counts", "stopped"] as const;

export async function captureCloseCases(
  classified = false,
  modes: readonly (typeof closeModes)[number][] = closeModes,
) {
  const cases = [];
  for (const mode of modes) {
    const f = captureCountsFixture({
      reused: mode === "mixed" ? ["sealed"] : mode === "reused" ? ["cards", "sealed"] : [],
    });
    const early = mode === "early" || mode === "stopped";
    if (early) {
      await f.ready();
      if (mode === "stopped")
        await f.store.ledger.stop({ runId: f.run().runId, requestId: f.run().runId, phase: "bootstrap" });
    } else {
      await f.acquire();
      f.clock.now = captureNow;
      const preview = await f.lifecycle.preview(captureSession(), { selection: f.selection, budget: f.budget });
      await f.lifecycle.preConfirm(captureSession(), {
        selection: f.selection,
        budget: f.budget,
        planFingerprint: preview.planFingerprint,
      });
    }
    f.clock.now = "2026-10-13T08:04:11.000Z";
    const boundary = await f.lifecycle.freeze(captureSession(), seal);
    const body = {
      runId: boundary.runId,
      ...seal,
      collection: { ...captureAuthority().collection, outcome: "bound" as const },
    };
    const snapshot = structuredClone(f.run());
    const finalEffects = mode === "no-effects" ? null : await f.deps.readEffects(boundary.frozenAt);
    const ledger = snapshot.quote ? await f.readCountEvidence() : null;
    if (ledger && mode === "unknown-counts") ledger.complete = false;
    const lifecycle = createCountCaptureLifecycle({
      ...f.deps,
      readEffects: async () => {
        if (!finalEffects) throw new Error("Synthetic effects read unavailable.");
        return finalEffects;
      },
      ...(ledger ? { readCountEvidence: async () => ledger } : {}),
    });
    const fixture = {
      environment: "staging",
      ownerHash: snapshot.ownerHash,
      snapshot,
      body,
      nowMs: Date.parse(f.clock.now),
      finalEffects,
      ledger,
    };
    const sendsBefore = f.fetch.mock.calls.length;
    let checkReplay: (() => Promise<void>) | undefined;
    if (mode === "full") {
      async function refuse(
        name: string,
        input: typeof body,
        at = f.clock.now,
        session = captureSession(),
        environment = "staging",
        stored = snapshot,
      ) {
        const now = f.clock.now;
        f.clock.now = at;
        try {
          const target =
            environment === "staging" ? lifecycle : createCountCaptureLifecycle({ ...f.deps, environment });
          await target.complete(session, input);
          throw new Error("Incumbent unexpectedly completed a forbidden case.");
        } catch (error) {
          if (!(error instanceof CountCaptureStopped)) throw error;
        } finally {
          f.clock.now = now;
        }
        cases.push({
          name,
          input: {
            ...fixture,
            environment,
            ownerHash: countCaptureSessionOwner(session, "staging"),
            snapshot: stored,
            body: input,
            nowMs: Date.parse(at),
          },
          output: { kind: "refused" },
        });
      }
      await refuse("different runner", { ...body, runnerRunId: "301" });
      await refuse("different dispatch", { ...body, dispatchId: "other-dispatch" });
      await refuse("different runner attempt", { ...body, runnerRunAttempt: 2 });
      await refuse("exactly expired", body, snapshot.expiresAt);
      await refuse(
        "different session owner",
        body,
        f.clock.now,
        captureSession({ actor: captureActor({ sessionId: "other-synthetic-session" }) }),
      );
      await refuse("production refuses", body, f.clock.now, captureSession(), "production");
      checkReplay = () =>
        refuse("completion replay", body, f.clock.now, captureSession(), "staging", structuredClone(f.run()));
    }
    const { receipt } = await lifecycle.complete(captureSession(), body);
    await checkReplay?.();
    if (f.fetch.mock.calls.length !== sendsBefore) throw new Error("Closing a capture contacted the provider fixture.");
    const { classification: _, ...draft } = receipt;
    cases.push({
      name: mode,
      input: fixture,
      output: classified ? { kind: "receipt", value: receipt } : { kind: "draft", value: draft },
    });
  }
  return cases;
}
