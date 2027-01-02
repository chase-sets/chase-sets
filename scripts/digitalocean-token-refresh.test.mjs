import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { clientFingerprint, setConfig } from "./digitalocean-oauth.mjs";
import { bundleName, emptyState, parseState, rotateSet } from "./digitalocean-token-refresh.mjs";
import { runRotation } from "./digitalocean-token-rotation.mjs";

const DAY = 86_400_000;
const THEN = Date.parse("2027-01-01T00:00:00Z");
const CFG = setConfig("DEPLOY");
const TEAM = CFG.teamId;

function bundle(chain, issuedAt = THEN, id = randomUUID()) {
  return {
    id,
    issuedAt,
    expiresAt: issuedAt + 30 * DAY,
    clientId: "example_client",
    accessToken: `doo_v1_test_${chain}`,
    refreshToken: `dor_v1_test_${chain}`,
    scope: Object.keys(CFG.scopes),
    teamId: TEAM,
  };
}

function model({ start = THEN + 12 * DAY, active = true, chains = ["A", "B", "C"] } = {}) {
  const config = { ...CFG, chains };
  const stored = {
    bundles: Object.fromEntries(chains.map((chain) => [chain, bundle(chain)])),
    state: emptyState(),
    targets: {},
  };
  if (active) stored.state.active = { chain: "A", id: stored.bundles.A.id, teamId: TEAM, swappedAt: THEN };
  const clock = { now: start };
  const consumed = new Set();
  const events = [];
  const ports = {
    now: () => clock.now,
    saveState: vi.fn(async (s) => {
      events.push(s.pending ? (s.pending.ready ? "ready" : "intent") : "state committed");
      stored.state = structuredClone(s);
    }),
    saveBundle: vi.fn(async (c, b) => {
      events.push("bundle");
      stored.bundles[c] = b;
    }),
    validate: vi.fn(async () => {
      events.push("validate");
      return true;
    }),
    refresh: vi.fn(async (previous, id) => {
      expect(stored.state.pending).toMatchObject({ id, previousId: previous.id, ready: false });
      expect(previous.id).not.toBe(stored.state.active?.id);
      expect(consumed.has(previous.refreshToken)).toBe(false);
      events.push("refresh");
      consumed.add(previous.refreshToken);
      return bundle(id, clock.now, id);
    }),
    writeTarget: vi.fn(async (target, token) => {
      events.push(target);
      stored.targets[target] = token;
    }),
    isRetiredSafe: vi.fn(async () => true),
  };
  const run = (options = {}, overrides = {}) =>
    rotateSet(
      { config, ...structuredClone(stored), state: parseState(JSON.stringify(stored.state), chains), ...options },
      { ...ports, ...overrides },
    );
  return { clock, events, ports, run, stored };
}

describe("one-way refresh journal", () => {
  it("persists a complete new bundle before scope validation, overlap writes, or the flip", async () => {
    const m = model();
    await expect(m.run()).resolves.toEqual({ action: "swapped", overdue: false, degraded: false });
    expect(m.events).toEqual(["intent", "refresh", "bundle", "validate", "ready", ...CFG.targets, "state committed"]);
    expect(m.stored.state).toMatchObject({ active: { chain: "B" }, pending: null, retiredAt: { A: m.clock.now } });
    expect(Object.values(m.stored.targets)).toEqual(CFG.targets.map(() => m.stored.bundles.B.accessToken));
    await expect(m.run()).resolves.toMatchObject({ action: "idle" });
    expect(m.ports.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["saveState", 1, "before", "unstarted"],
    ["saveState", 1, "after", "quarantine"],
    ["refresh", 1, "before", "quarantine"],
    ["refresh", 1, "after", "quarantine"],
    ["saveBundle", 1, "before", "quarantine"],
    ["saveBundle", 1, "after", "resume"],
    ["validate", 1, "before", "resume"],
    ["validate", 1, "after", "resume"],
    ["saveState", 2, "before", "resume"],
    ["saveState", 2, "after", "resume"],
    ...CFG.targets.flatMap((_, i) => [
      ["writeTarget", i + 1, "before", "resume"],
      ["writeTarget", i + 1, "after", "resume"],
    ]),
    ["saveState", 3, "before", "resume"],
    ["saveState", 3, "after", "already committed"],
  ])("restart after %s #%i %s side effect: %s", async (op, at, when, outcome) => {
    const m = model();
    let calls = 0;
    const crashing = async (...args) => {
      if (++calls !== at) return m.ports[op](...args);
      if (when === "after") await m.ports[op](...args);
      throw new Error("process lost");
    };
    await expect(m.run({}, { [op]: crashing })).rejects.toThrow("process lost");
    const firstRefreshes = m.ports.refresh.mock.calls.length;
    if (outcome === "quarantine") {
      await expect(m.run()).resolves.toMatchObject({ action: expect.stringMatching(/quarantined/), degraded: true });
      expect(m.ports.refresh).toHaveBeenCalledTimes(firstRefreshes);
      expect(m.ports.writeTarget).not.toHaveBeenCalled();
      expect(m.stored.state).toMatchObject({
        active: { chain: "A" },
        pending: null,
        quarantine: { B: expect.any(String) },
      });
      await expect(m.run()).resolves.toMatchObject({ action: "swapped", degraded: true });
      expect(m.stored.state.active.chain).toBe("C");
      return;
    }
    await expect(m.run()).resolves.toMatchObject({ action: outcome === "already committed" ? "idle" : "swapped" });
    expect(m.ports.refresh).toHaveBeenCalledTimes(1);
    expect(m.stored.state.active.chain).toBe("B");
    expect(Object.values(m.stored.targets)).toEqual(CFG.targets.map(() => m.stored.bundles.B.accessToken));
  });

  it("does not write targets if exact scope validation refuses the durable bundle", async () => {
    const m = model();
    await expect(m.run({}, { validate: async () => false })).resolves.toMatchObject({
      action: expect.stringMatching(/scope refusal/),
      degraded: true,
    });
    expect(m.ports.saveBundle).toHaveBeenCalledOnce();
    expect(m.ports.writeTarget).not.toHaveBeenCalled();
    expect(m.stored.state.active.chain).toBe("A");
  });

  it("services a spare before 24 days without rewriting targets or shortening the retire hold", async () => {
    const m = model({ start: THEN + 21 * DAY });
    m.stored.state.active.swappedAt = THEN + 12 * DAY;
    m.stored.state.retiredAt.B = THEN + 19 * DAY;
    await expect(m.run()).resolves.toMatchObject({ action: "spare refreshed" });
    expect(m.ports.saveBundle.mock.calls[0][0]).toBe("C");
    expect(m.stored.state.active.chain).toBe("A");
    expect(m.ports.isRetiredSafe).not.toHaveBeenCalled();
    expect(m.ports.writeTarget).not.toHaveBeenCalled();
  });

  it("reports an overdue DEPLOY swap instead of refreshing the chain a cluster could still use", async () => {
    const m = model({ start: THEN + 14 * DAY, chains: ["A", "B"] });
    m.stored.state.retiredAt.B = THEN + DAY;
    await expect(m.run({}, { isRetiredSafe: async () => false })).resolves.toEqual({
      action: "swap blocked; no safe idle chain",
      overdue: true,
      degraded: false,
    });
    expect(m.ports.refresh).not.toHaveBeenCalled();
  });
});

it("requires a seed proof of the exact bundles and never spends candidate A or writes targets during proof", async () => {
  const m = model({ start: THEN, active: false });
  const { A, B, C } = m.stored.bundles;
  await expect(m.run({ activate: "A" })).rejects.toThrow("requires seed proof");
  await expect(m.run({ prove: true })).resolves.toMatchObject({
    action: "seed chain independence proved",
    degraded: false,
  });
  expect(m.ports.refresh.mock.calls).toEqual([[B, m.stored.bundles.B.id]]);
  expect(m.stored.state.seedProof).toEqual({ A: A.id, B: m.stored.bundles.B.id, C: C.id });
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
  m.stored.bundles.C = bundle("reseeded");
  await expect(m.run({ activate: "A" })).rejects.toThrow("requires seed proof");
  await expect(m.run({ prove: true })).resolves.toMatchObject({
    action: "seed chain independence proved",
    degraded: false,
  });
  await expect(m.run({ activate: "A" })).resolves.toMatchObject({ action: "activated" });
  expect(m.stored.bundles.A).toEqual(A);
});

it("does not repeat an ambiguous initial proof refresh or accept it for activation", async () => {
  const m = model({ start: THEN, active: false });
  await expect(
    m.run(
      { prove: true },
      {
        saveBundle: async () => {
          throw new Error("lost after POST");
        },
      },
    ),
  ).rejects.toThrow("lost after POST");
  await expect(m.run({ prove: true })).resolves.toMatchObject({
    action: expect.stringContaining("quarantined"),
    degraded: true,
  });
  expect(m.ports.refresh).toHaveBeenCalledOnce();
  await expect(m.run({ activate: "A" })).rejects.toThrow("every configured chain seeded");
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
});

it.each([false, true])("proves a repair after another safe idle chain refreshes (swap due: %s)", async (due) => {
  const m = model({ start: due ? THEN + 12 * DAY : THEN });
  const { A, B, C } = m.stored.bundles;
  m.stored.state.quarantine.B = randomUUID();
  m.stored.state.repair = { chain: "B", id: B.id, witness: null };
  await expect(m.run()).resolves.toMatchObject({ action: due ? "swapped" : "spare refreshed", degraded: true });
  expect(m.ports.refresh.mock.calls[0][0]).toEqual(C);
  expect(m.stored.state.quarantine.B).toBeDefined();
  expect(m.stored.state.repair.witness).toEqual({ chain: "C", id: m.stored.bundles.C.id });
  await expect(m.run()).resolves.toMatchObject({ action: "repaired chain proved", degraded: false });
  expect(m.ports.refresh.mock.calls[1][0]).toEqual(B);
  expect(m.stored.bundles.A).toEqual(A);
  expect(m.stored.state.repair).toBeUndefined();
  expect(m.stored.state.quarantine.B).toBeUndefined();
  expect(m.ports.writeTarget).toHaveBeenCalledTimes(due ? CFG.targets.length : 0);
});

it("keeps the repair quarantined when a witness refresh is unsafe or the repaired refresh is ambiguous", async () => {
  const m = model({ start: THEN + 2 * DAY });
  m.stored.state.quarantine.B = randomUUID();
  m.stored.state.repair = { chain: "B", id: m.stored.bundles.B.id, witness: null };
  m.stored.state.retiredAt.C = THEN;
  await expect(m.run()).resolves.toMatchObject({ action: "idle", degraded: true });
  expect(m.ports.refresh).not.toHaveBeenCalled();
  m.clock.now = THEN + 8 * DAY;
  await expect(m.run()).resolves.toMatchObject({ action: "spare refreshed", degraded: true });
  await expect(
    m.run(
      {},
      {
        saveBundle: async () => {
          throw new Error("lost after POST");
        },
      },
    ),
  ).rejects.toThrow("lost after POST");
  await expect(m.run()).resolves.toMatchObject({ action: expect.stringContaining("quarantined"), degraded: true });
  expect(m.stored.state.quarantine.B).toBe(m.stored.bundles.B.id);
  expect(m.stored.state.repair).toBeUndefined();
  expect(m.ports.refresh).toHaveBeenCalledTimes(2);
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
});

it("can prove a repair if an overdue swap has no other safe idle chain", async () => {
  const m = model({ start: THEN + 14 * DAY });
  const { A, B, C } = m.stored.bundles;
  m.stored.state.quarantine.B = randomUUID();
  m.stored.state.repair = { chain: "B", id: B.id, witness: { chain: "C", id: C.id } };
  m.stored.state.retiredAt.C = THEN + 10 * DAY;
  await expect(m.run()).resolves.toMatchObject({ action: "repaired chain proved", overdue: true, degraded: false });
  expect(m.ports.refresh.mock.calls[0][0]).toEqual(B);
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
  expect(m.stored.bundles.A).toEqual(A);
  await expect(m.run()).resolves.toMatchObject({ action: "swapped", overdue: false, degraded: false });
  expect(m.stored.state.active.chain).toBe("B");
});

it.each(["before", "after"])(
  "alarms and keeps a repaired chain quarantined if the active grant dies %s refresh",
  async (when) => {
    const m = model({ start: THEN });
    const { A, B, C } = m.stored.bundles;
    m.stored.state.quarantine.B = randomUUID();
    m.stored.state.repair = { chain: "B", id: B.id, witness: { chain: "C", id: C.id } };
    const validate = async (b) => b.id !== A.id || (when === "after" && m.ports.refresh.mock.calls.length === 0);
    await expect(m.run({}, { validate })).rejects.toThrow("Active grant failed during repair");
    expect(m.ports.refresh).toHaveBeenCalledTimes(when === "after" ? 1 : 0);
    expect(m.ports.writeTarget).not.toHaveBeenCalled();
    expect(m.stored.state.active.id).toBe(A.id);
    expect(m.stored.state.quarantine.B).toBeDefined();
    if (when === "after") {
      await expect(m.run({}, { validate })).rejects.toThrow("Active grant failed during repair");
      expect(m.ports.refresh).toHaveBeenCalledOnce();
    }
  },
);

it("activates DEPLOY only with proof for the chosen bundle, then removes the candidate", async () => {
  const m = model({ active: false, start: THEN });
  const models = {
    DEPLOY: m,
    REGISTRY: model({ active: false, start: THEN }),
    READONLY: model({ active: false, start: THEN }),
  };
  let seedProofs;
  const github = {
    readState: async (set) => structuredClone(models[set].stored.state),
    readClientFingerprint: async () => clientFingerprint({ clientId: "example_client", clientSecret: "test_secret" }),
    saveState: (set, state) => models[set].ports.saveState(state),
    saveBundle: (set, chain, b) => models[set].ports.saveBundle(chain, b),
    writeTarget: (target, _name, token) => m.ports.writeTarget(target, token),
    isRetiredSafe: m.ports.isRetiredSafe,
    verifyDeployProof: vi.fn(),
    saveSeedProof: vi.fn(async (_, proofs) => {
      seedProofs = proofs;
    }),
    verifySeedProof: vi.fn(async (set, _, proof) =>
      seedProofs?.[set] === undefined ? false : JSON.stringify(seedProofs[set]) === JSON.stringify(proof),
    ),
    cleanupDeployCandidate: vi.fn(async () => {}),
  };
  const oauth = {
    validate: async () => ({ ok: true }),
    refresh: (previous, id) =>
      Object.values(models)
        .find((model) => Object.values(model.stored.bundles).some((bundle) => bundle?.id === previous.id))
        .ports.refresh(previous, id),
  };
  const env = {
    GITHUB_REPOSITORY: "chase-sets/chase-sets",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF:
      "chase-sets/chase-sets/.github/workflows/platform-digitalocean-token-refresh.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ID: "123456001",
    GITHUB_RUN_ATTEMPT: "1",
    DIGITALOCEAN_OAUTH_CLIENT: JSON.stringify({ clientId: "example_client", clientSecret: "test_secret" }),
    DO_ROTATION_MODE: "activate",
    DO_ROTATION_SET: "DEPLOY",
    DO_ROTATION_PROOF_RUN: "123456789",
  };
  const reports = [];
  const run = (mode = "activate", set = "DEPLOY") =>
    runRotation(
      {
        ...env,
        DO_ROTATION_MODE: mode,
        DO_ROTATION_SET: set,
        ...Object.fromEntries(
          Object.entries(models).flatMap(([name, { stored }]) =>
            CFG.chains.map((chain) => [bundleName(name, chain), JSON.stringify(stored.bundles[chain])]),
          ),
        ),
      },
      { github, createOauth: () => oauth, now: () => m.clock.now, write: (line) => reports.push(line) },
    );
  github.verifyDeployProof.mockResolvedValueOnce(false).mockResolvedValue(true);
  await expect(run()).resolves.toBe(1);
  expect(github.verifyDeployProof).not.toHaveBeenCalled();
  await expect(run("prove")).resolves.toBe(1);
  const registryB = models.REGISTRY.stored.bundles.B;
  models.REGISTRY.stored.bundles.B = null;
  await expect(run("prove", "ALL")).resolves.toBe(1);
  expect(m.stored.state.seedProof).toBeDefined();
  expect(github.saveSeedProof).not.toHaveBeenCalled();
  await expect(run()).resolves.toBe(1);
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
  models.REGISTRY.stored.bundles.B = registryB;
  await expect(run("prove", "ALL")).resolves.toBe(0);
  expect(github.saveSeedProof).toHaveBeenCalledWith(
    "123456001",
    expect.objectContaining({ READONLY: expect.any(Object), REGISTRY: expect.any(Object), DEPLOY: expect.any(Object) }),
  );
  await expect(run()).resolves.toBe(1);
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
  await expect(run()).resolves.toBe(0);
  expect(github.verifyDeployProof).toHaveBeenLastCalledWith("123456789", m.stored.bundles.A);
  expect(m.stored.state.active.chain).toBe("A");
  expect(github.cleanupDeployCandidate).toHaveBeenCalledOnce();
  expect(m.ports.refresh).toHaveBeenCalledOnce();
  expect(reports.join(" ")).not.toContain("doo_v1_");
});
