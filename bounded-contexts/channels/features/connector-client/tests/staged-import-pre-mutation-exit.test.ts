import { describe, expect, it } from "vitest";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import {
  assertStagedImportTimingTransition,
  prepareStagedImportDispatch,
  type StagedImportTiming,
} from "../domain/staged-import-dispatch";
import { mutatedStagedImport } from "./coordinator-mutation-support";
import { floorFixture, hop, validationRejectedResult } from "./staged-import-floor-test-support";

type Kind = "read" | "mutation";
type Edit = readonly [string, string];
const releaseAfterMutation: Edit = ['plan.requests.slice(0, sent).every((hop) => hop.kind === "read")', "true"];
const writesBypass: Edit = ["writes === 0 &&", ""];
const busyBypass: Edit = ["!busy &&", ""];
const stoppedBypass: Edit = ["!stopped &&", ""];
const intentBypass: Edit = ['timing.state !== "intent" &&', ""];
const fenceBypass: Edit = ["!readsOnly || !(await ports.fence())", "!readsOnly"];
const boundBypass: Edit = ["!bound &&", ""];
const bindCatchLatchBypass: Edit = [
  'stopped = true;\n          throw new StagedImportDispatchError("staged-import-outcome-unknown");\n        }\n        // The report scope',
  'throw new StagedImportDispatchError("staged-import-outcome-unknown");\n        }\n        // The report scope',
];
const bindStatusLatchBypass: Edit = [
  'throw new StagedImportDispatchError("staged-import-bind-invalid");\n        stopped = true;',
  'throw new StagedImportDispatchError("staged-import-bind-invalid");',
];
const bindFitCredit: Edit = ["fit(plan.platformReadMs);", "fit(plan.platformReadMs, true);"];
const bindAbortBypass: Edit = ['text === "{}" && !signal.aborted', 'text === "{}"'];
const bindBodyBypass: Edit = ['response.ok && text === "{}"', "response.ok"];
const bindPostedBypass: Edit = ["bindPosted ||", ""];
const bindStatusBypass: Edit = ["response.status === 400 && bindRefusedAsInvalid(text)", "bindRefusedAsInvalid(text)"];
const invalidInput = () => Response.json({ code: "report-refused", reason: "invalid-input" }, { status: 400 });

/** The real handle over a prepared journal unit; every save is checked against the existing transition law. */
async function handle(kinds: readonly Kind[], edits: readonly Edit[] = [], providerOrigin = "http://127.0.0.1:9") {
  const f = await floorFixture(
    kinds.map(() => 1000),
    kinds,
  );
  f.ports.executors = [{ ...f.executor, prepare: async () => ({ ready: true }) }];
  await createConnectorOperationCoordinator(f.ports).coordinate(f.input);
  let current = await f.journal.read(f.input.connectionId);
  const unit = { reservation: current.reservations[0]!, members: current.members };
  const prepared = await f.executor.prepare(unit);
  if (!prepared.ready) throw new Error("synthetic-prepare-refused");
  const saves: StagedImportTiming[] = [];
  const hooks: {
    wait?(): void;
    provider?(): void;
    slot?(): Promise<void>;
    failPolicy?: boolean;
    /** The platform's answer to the run bind; the default forwards to the fixture, which binds. */
    bind?(request: Request): Promise<Response>;
  } = {};
  let fence = true;
  const factory = edits.length
    ? mutatedStagedImport({ dispatch: edits }).prepareStagedImportDispatch
    : prepareStagedImportDispatch;
  const guard = await factory({
    unit,
    preparation: prepared.stagedImport,
    dispatchDeadlineMs: 600000,
    epoch: "synthetic-epoch",
    platformOrigin: f.ports.platformOrigin,
    providerOrigin,
    accessToken: "SYNTHETIC",
    monotonic: f.ports.clock.monotonic,
    provider: async (_signal, prepare, send) => {
      await hooks.slot?.();
      await prepare();
      return send((req) => {
        hooks.provider?.();
        return f.request(req);
      });
    },
    wait: async (ms) => {
      hooks.wait?.();
      await f.ports.wait(ms);
    },
    current: () => current,
    fence: async () => fence,
    save: async (timing) => {
      const before = saves.at(-1);
      saves.push(timing);
      if (before) assertStagedImportTimingTransition(before, timing);
      current = { ...current, reservations: [{ ...unit.reservation, stagedImport: timing }] };
    },
    request: async (request) => {
      if (request.url.includes("dispatch-policy") && hooks.failPolicy) return new Response(null, { status: 500 });
      if (hooks.bind && new URL(request.url).pathname.endsWith("/report")) return hooks.bind(request);
      return f.request(request);
    },
  });
  const send = (index: number, signal = new AbortController().signal) =>
    guard.send(`synthetic-hop-${index}`, hop(), signal);
  const released = () => saves.filter((timing) => timing.state === "released");
  const bind = (signal = new AbortController().signal) =>
    guard.bind({ batchDigest: "d".repeat(64), csvHeader: [], members: [] }, "5".repeat(64), signal);
  return {
    f,
    guard,
    send,
    bind,
    saves,
    hooks,
    released,
    setFence: (value: boolean) => {
      fence = value;
    },
  };
}

describe("staged-import-pre-mutation-exit (synthetic, no provider authority)", () => {
  it("binds once, for the prepared batch only, and no write leaves before it", async () => {
    const h = await handle(["read", "mutation", "mutation"]);
    await h.send(0);
    await expect(h.send(1)).rejects.toThrow("staged-import-authority-refused");
    await expect(
      h.guard.bind(
        { batchDigest: "e".repeat(64), csvHeader: [], members: [] },
        "5".repeat(64),
        new AbortController().signal,
      ),
    ).rejects.toThrow("staged-import-authority-refused");
    expect(h.guard.boundRunId()).toBeNull();
    await h.bind();
    expect(h.guard.boundRunId()).toBe(`tcgplayer-staged-${"d".repeat(64)}`);
    await expect(h.bind()).rejects.toThrow("staged-import-authority-refused");
    await h.send(1);
    expect(h.f.starts).toEqual([60000, 120000]);
  });

  it("refuses a bind that no longer fits before posting it, and every write stays refused", async () => {
    const h = await handle(["read", "mutation"]);
    await h.send(0);
    h.f.advance(590_000);
    await expect(h.bind()).rejects.toThrow("staged-import-bind-unfit");
    expect(h.f.binds).toEqual([]);
    expect(h.guard.boundRunId()).toBeNull();
    await expect(h.send(1)).rejects.toThrow("staged-import-authority-refused");
  });

  it("does not record an intent or consume a hop timeout while the shared slot is pending or refused", async () => {
    const h = await handle(["mutation"]);
    await h.bind();
    h.hooks.slot = async () => {
      await h.f.ports.wait(10_000);
      expect(h.saves.map((row) => row.state)).toEqual(["admitted"]);
      throw new Error("provider-cooling-down");
    };
    await expect(h.send(0)).rejects.toThrow("provider-cooling-down");
    expect(h.saves.map((row) => row.state)).toEqual(["admitted"]);
    expect(h.f.starts).toHaveLength(0);
    const delayed = await handle(["mutation"]);
    await delayed.bind();
    delayed.hooks.slot = () => delayed.f.ports.wait(10_000);
    await delayed.send(0);
    expect(delayed.f.starts).toEqual([70_000]);
    expect(delayed.saves.at(-1)?.state).toBe("completed");
  });

  it("refuses a dispatch whose provider origin is the platform origin", async () => {
    // The floor fixture's platform origin.
    await expect(handle(["read"], [], "https://synthetic.invalid")).rejects.toThrow("staged-import-authority-refused");
  });

  it.each([
    ["a staged executor without a provider origin", { providerOrigin: undefined }],
    ["a staged executor addressing the platform origin", { providerOrigin: "https://synthetic.invalid" }],
    ["a staged executor on a non-default https port", { providerOrigin: "https://synthetic-provider.invalid:8443" }],
    ["a provider origin on a non-staged executor", { providerRequests: undefined }],
  ] as const)("refuses %s at registration", async (_label, change) => {
    const f = await floorFixture([1000], ["read"]);
    expect(f.ports.platformOrigin).toBe("https://synthetic.invalid");
    expect(() =>
      createConnectorOperationCoordinator({ ...f.ports, executors: [{ ...f.executor, ...change }] }),
    ).toThrow("protocol-violation");
    expect(() => createConnectorOperationCoordinator({ ...f.ports, executors: [f.executor] })).not.toThrow();
  });

  it.each([
    [["read", "mutation", "mutation"], 1],
    [["read", "read", "mutation"], 2],
    [["mutation"], 0],
  ] as const)("after %j with %i read(s) it saves released, then refuses every later send", async (kinds, reads) => {
    const h = await handle(kinds);
    for (let index = 0; index < reads; index++) await h.send(index);
    await h.guard.refuseBeforeMutation();
    expect(h.released()).toEqual([
      expect.objectContaining({
        state: "released",
        requestIndex: reads,
        lastStart: reads ? 60000 * reads : null,
        lastCompletion: reads ? 60000 * reads + 1000 : null,
      }),
    ]);
    await expect(h.send(reads)).rejects.toThrow("staged-import-authority-refused");
    await expect(h.guard.finish()).rejects.toThrow("staged-import-outcome-unknown");
    await expect(h.guard.refuseBeforeMutation()).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.f.starts).toHaveLength(reads);
    expect(h.released()).toHaveLength(1);
  });
  it("the released reads keep their floor credit for the next same-epoch dispatch only", async () => {
    for (const sameEpoch of [true, false]) {
      const f = await floorFixture([1000, 1000], ["read", "mutation"]);
      const dispatchAll = f.executor.dispatchOnce;
      f.ports.executors = [
        {
          ...f.executor,
          dispatchOnce: async (unit, signal, pull, stagedImport, live) => {
            if (unit.reservation.reservationId !== "reservation-1")
              return dispatchAll(unit, signal, pull, stagedImport, live);
            await stagedImport!.send("synthetic-hop-0", hop());
            return validationRejectedResult(unit, f.settlement);
          },
        },
      ];
      const first = createConnectorOperationCoordinator(f.ports);
      await first.coordinate(f.input);
      f.claims.push({
        ...f.claim,
        reservationId: "reservation-2",
        operations: f.claim.operations.map((row) => ({ ...row, operationId: "operation-2", attemptId: "attempt-2" })),
      });
      await (sameEpoch ? first : createConnectorOperationCoordinator(f.ports)).coordinate(f.input);
      expect(f.starts).toEqual(sameEpoch ? [60000, 120000, 180000] : [60000, 121000, 181000]);
    }
  });
  // The planned kinds, the counted actual writes and the bound run each refuse on their own; only removing all
  // three releases.
  it.each([
    ["none", [], false],
    ["plan", [releaseAfterMutation], false],
    ["writes", [writesBypass], false],
    ["bound", [boundBypass], false],
    ["plan+writes", [releaseAfterMutation, writesBypass], false],
    ["plan+writes+bound", [releaseAfterMutation, writesBypass, boundBypass], true],
  ] as const)("after a started mutation it throws and latches; bypass=%s", async (_name, edits, bypass) => {
    const h = await handle(["read", "mutation", "mutation"], edits);
    await h.send(0);
    await h.bind();
    await h.send(1);
    const refusal = h.guard.refuseBeforeMutation();
    if (bypass) await refusal;
    else await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.released()).toHaveLength(bypass ? 1 : 0);
    await expect(h.send(2)).rejects.toThrow("staged-import-authority-refused");
    expect(h.f.starts).toEqual([60000, 120000]);
  });
  it.each([
    ["none", []],
    ["stopped", [stoppedBypass]],
    ["stopped+intent", [stoppedBypass, intentBypass]],
  ] as const)("in intent after an aborted read it throws; bypass=%s", async (name, edits) => {
    const h = await handle(["read", "mutation"], edits);
    const abort = new AbortController();
    h.hooks.provider = () => abort.abort();
    await expect(h.send(0, abort.signal)).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.saves.at(-1)?.state).toBe("intent");
    const refusal = h.guard.refuseBeforeMutation();
    // Only removing both STOP and the intent guard reaches the release sink; the journal law then refuses it.
    if (name === "stopped+intent") await expect(refusal).rejects.toThrow("stale-fence");
    else await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.released()).toHaveLength(name === "stopped+intent" ? 1 : 0);
  });
  it("in intent while its read is in flight it throws", async () => {
    const h = await handle(["read", "mutation"]);
    let refusal: Promise<void> | undefined;
    h.hooks.provider = () => {
      refusal = h.guard.refuseBeforeMutation();
      refusal.catch(() => undefined);
    };
    await h.send(0);
    await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.released()).toEqual([]);
    await expect(h.send(1)).rejects.toThrow("staged-import-authority-refused");
  });
  it.each([false, true])("while busy before R0 starts it throws; busy-bypass=%s", async (bypass) => {
    const h = await handle(["read", "mutation"], bypass ? [busyBypass] : []);
    let refusal: Promise<void> | undefined;
    h.hooks.wait = () => {
      refusal = h.guard.refuseBeforeMutation();
      refusal.catch(() => undefined);
    };
    await h.send(0).catch(() => undefined);
    // The bypassed release races the in-flight send's intent; either order reaches the release sink.
    if (bypass) await refusal?.catch(() => undefined);
    else await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.released()).toHaveLength(bypass ? 1 : 0);
  });
  it.each([false, true])("with a failed fence it throws and latches; fence-bypass=%s", async (bypass) => {
    const h = await handle(["read", "mutation"], bypass ? [fenceBypass] : []);
    await h.send(0);
    h.setFence(false);
    const refusal = h.guard.refuseBeforeMutation();
    if (bypass) await refusal;
    else await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.released()).toHaveLength(bypass ? 1 : 0);
    h.setFence(true);
    await expect(h.send(1)).rejects.toThrow("staged-import-authority-refused");
    expect(h.f.starts).toEqual([60000]);
  });
  it.each([false, true])("after a stopped send with nothing started it throws; stopped-bypass=%s", async (bypass) => {
    const h = await handle(["read", "mutation"], bypass ? [stoppedBypass] : []);
    h.hooks.failPolicy = true;
    await expect(h.send(0)).rejects.toThrow("staged-import-policy-unavailable");
    expect(h.f.starts).toEqual([]);
    const refusal = h.guard.refuseBeforeMutation();
    if (bypass) await refusal;
    else await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
    expect(h.released()).toHaveLength(bypass ? 1 : 0);
  });

  it.each([
    ["a lost bind", () => Promise.reject(new TypeError("network")), [bindCatchLatchBypass]],
    ["an oversize bind answer", async () => new Response("x".repeat(9000)), [bindCatchLatchBypass]],
    ["a server error", async () => new Response(null, { status: 500 }), [bindStatusLatchBypass]],
    ["a stale-fence refusal", async () => new Response(null, { status: 409 }), [bindStatusLatchBypass]],
    ["a success with another body", async () => Response.json({ bound: true }), [bindStatusLatchBypass]],
  ] as const)("after %s the bind may have happened: it stops unknown and latches", async (_name, answer, latch) => {
    for (const bypass of [false, true]) {
      const h = await handle(["read", "mutation"], bypass ? latch : []);
      await h.send(0);
      h.hooks.bind = answer;
      await expect(h.bind()).rejects.toThrow("staged-import-outcome-unknown");
      expect(h.guard.boundRunId()).toBeNull();
      // A second bind that the server would accept must not be posted once the first is ambiguous.
      h.hooks.bind = async () => Response.json({});
      await expect(h.bind()).rejects.toThrow("staged-import-authority-refused");
      expect(h.guard.boundRunId()).toBeNull();
      await expect(h.send(1)).rejects.toThrow("staged-import-authority-refused");
      // The ambiguous bind may have bound a run, so the batch is never released as a run-less hold;
      // only the stop latch keeps it unknown.
      const refusal = h.guard.refuseBeforeMutation();
      if (bypass) await refusal;
      else await expect(refusal).rejects.toThrow("staged-import-outcome-unknown");
      expect(h.released()).toHaveLength(bypass ? 1 : 0);
    }
  });

  it("accepts only an exact empty acknowledgement as bound", async () => {
    for (const bypass of [false, true]) {
      const h = await handle(["read", "mutation"], bypass ? [bindBodyBypass] : []);
      await h.send(0);
      h.hooks.bind = async () => Response.json({ code: "report-refused", reason: "invalid-input" });
      const bound = h.bind();
      if (bypass) await bound;
      else await expect(bound).rejects.toThrow("staged-import-outcome-unknown");
      expect(h.guard.boundRunId()).toBe(bypass ? `tcgplayer-staged-${"d".repeat(64)}` : null);
    }
  });

  it("treats an acknowledgement that arrives after its caller aborted as unknown, not bound", async () => {
    for (const bypass of [false, true]) {
      const h = await handle(["read", "mutation"], bypass ? [bindAbortBypass] : []);
      await h.send(0);
      const abort = new AbortController();
      h.hooks.bind = async () => {
        abort.abort();
        return Response.json({});
      };
      const bound = h.bind(abort.signal);
      if (bypass) await bound;
      else await expect(bound).rejects.toThrow("staged-import-outcome-unknown");
      expect(h.guard.boundRunId()).toBe(bypass ? `tcgplayer-staged-${"d".repeat(64)}` : null);
    }
  });

  it("decides a bind refusal before binding only for the transport's own 400 invalid-input answer", async () => {
    const refused = await handle(["read", "mutation"]);
    await refused.send(0);
    refused.hooks.bind = async () => invalidInput();
    await expect(refused.bind()).rejects.toThrow("staged-import-bind-invalid");
    await refused.guard.refuseBeforeMutation();
    expect(refused.released()).toHaveLength(1);
    for (const bypass of [false, true]) {
      const h = await handle(["read", "mutation"], bypass ? [bindStatusBypass] : []);
      await h.send(0);
      h.hooks.bind = async () => Response.json({ code: "report-refused", reason: "invalid-input" }, { status: 409 });
      await expect(h.bind()).rejects.toThrow(bypass ? "staged-import-bind-invalid" : "staged-import-outcome-unknown");
    }
  });

  it("posts no second bind after a 400 invalid-input refusal, and still releases the run-less hold", async () => {
    for (const bypass of [false, true]) {
      const h = await handle(["read", "mutation"], bypass ? [bindPostedBypass] : []);
      await h.send(0);
      let posts = 0;
      h.hooks.bind = async () => (++posts === 1 ? invalidInput() : Response.json({}));
      await expect(h.bind()).rejects.toThrow("staged-import-bind-invalid");
      const again = h.bind();
      if (bypass) await again;
      else await expect(again).rejects.toThrow("staged-import-authority-refused");
      expect(posts).toBe(bypass ? 2 : 1);
      expect(h.guard.boundRunId()).toBe(bypass ? `tcgplayer-staged-${"d".repeat(64)}` : null);
      if (bypass) continue;
      await expect(h.send(1)).rejects.toThrow("staged-import-authority-refused");
      await h.guard.refuseBeforeMutation();
      expect(h.released()).toHaveLength(1);
    }
  });

  it("counts the bind as its own platform round trip ahead of every remaining hop", async () => {
    // After the read, the fixture has 600 s - 61 s of deadline left; the remaining mutation costs 1000 ms
    // plus one platform read per remaining hop, parsing and report (1 ms each), plus the bind itself (1 ms).
    const left = 600_000 - 61_000;
    for (const [bypass, slack, fits] of [
      [false, 1004, true],
      [false, 1003, false],
      [true, 1003, true],
    ] as const) {
      const h = await handle(["read", "mutation"], bypass ? [bindFitCredit] : []);
      await h.send(0);
      h.f.advance(left - slack);
      const bound = h.bind();
      if (fits) await bound;
      else await expect(bound).rejects.toThrow("staged-import-bind-unfit");
    }
  });
});
