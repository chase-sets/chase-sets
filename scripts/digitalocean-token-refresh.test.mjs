import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { clientFingerprint, setConfig } from "./digitalocean-oauth.mjs";
import { bundleName, emptyState, rotateSet } from "./digitalocean-token-refresh.mjs";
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
      expect(previous.id).not.toBe(stored.state.active.id);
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
    rotateSet({ config, ...structuredClone(stored), ...options }, { ...ports, ...overrides });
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

it("activates DEPLOY only with proof for the chosen bundle, then removes the candidate", async () => {
  const m = model({ active: false, start: THEN });
  const github = {
    readState: async () => structuredClone(m.stored.state),
    readClientFingerprint: async () => clientFingerprint({ clientId: "example_client", clientSecret: "test_secret" }),
    saveState: (_, state) => m.ports.saveState(state),
    saveBundle: (_, chain, b) => m.ports.saveBundle(chain, b),
    writeTarget: (target, _name, token) => m.ports.writeTarget(target, token),
    isRetiredSafe: m.ports.isRetiredSafe,
    verifyDeployProof: vi.fn(),
    cleanupDeployCandidate: vi.fn(async () => {}),
  };
  const oauth = { validate: async () => ({ ok: true }), refresh: m.ports.refresh };
  const env = {
    GITHUB_REPOSITORY: "chase-sets/chase-sets",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF:
      "chase-sets/chase-sets/.github/workflows/platform-digitalocean-token-refresh.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    DIGITALOCEAN_OAUTH_CLIENT: JSON.stringify({ clientId: "example_client", clientSecret: "test_secret" }),
    DO_ROTATION_MODE: "activate",
    DO_ROTATION_SET: "DEPLOY",
    DO_ROTATION_PROOF_RUN: "123456789",
    ...Object.fromEntries(
      CFG.chains.map((chain) => [bundleName("DEPLOY", chain), JSON.stringify(m.stored.bundles[chain])]),
    ),
  };
  const reports = [];
  const run = () =>
    runRotation(env, { github, createOauth: () => oauth, now: () => m.clock.now, write: (line) => reports.push(line) });
  github.verifyDeployProof.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(run()).resolves.toBe(1);
  expect(m.ports.writeTarget).not.toHaveBeenCalled();
  await expect(run()).resolves.toBe(0);
  expect(github.verifyDeployProof).toHaveBeenLastCalledWith("123456789", m.stored.bundles.A);
  expect(m.stored.state.active.chain).toBe("A");
  expect(github.cleanupDeployCandidate).toHaveBeenCalledOnce();
  expect(m.ports.refresh).not.toHaveBeenCalled();
  expect(reports.join(" ")).not.toContain("doo_v1_");
});
