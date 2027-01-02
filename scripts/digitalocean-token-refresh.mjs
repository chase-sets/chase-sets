import { randomUUID } from "node:crypto";
import { parseCredentialBundle } from "./lib/credential-bundle.mjs";

const DAY = 86_400_000;
const HOUR = DAY / 24;
const RETIRED_GRACE = 7 * DAY;

export const ROTATION_ENVIRONMENT = "secret-rotation";
export const bundleName = (set, chain) => `DIGITALOCEAN_OAUTH_${set}_${chain}_BUNDLE`;
export const stateName = (set) => `DIGITALOCEAN_OAUTH_${set}_STATE`;
export const validTeamId = (value) => typeof value === "string" && /^[a-f0-9-]{16,64}$/i.test(value);

export function parseBundle(raw) {
  if (!raw) return null;
  try {
    const { id, clientId, issuedAt, expiresAt, accessToken, refreshToken, scope, teamId } = parseCredentialBundle(
      raw,
      "OAuth bundle",
    );
    if (
      /^[a-f0-9-]{36}$/.test(id) &&
      typeof clientId === "string" &&
      /^[A-Za-z0-9_-]{8,128}$/.test(clientId) &&
      (teamId === undefined || validTeamId(teamId)) &&
      Number.isSafeInteger(issuedAt) &&
      Number.isSafeInteger(expiresAt) &&
      issuedAt > 0 &&
      expiresAt - issuedAt >= 29 * DAY &&
      expiresAt - issuedAt <= 31 * DAY &&
      typeof accessToken === "string" &&
      /^doo_v1_[A-Za-z0-9_-]+$/.test(accessToken) &&
      typeof refreshToken === "string" &&
      /^dor_v1_[A-Za-z0-9_-]+$/.test(refreshToken)
    ) {
      return { id, clientId, issuedAt, expiresAt, accessToken, refreshToken, scope, teamId };
    }
  } catch {
    // A bundle is a secret; never report which value or byte failed parsing.
  }
  throw new Error("Invalid confidential-client token bundle");
}

export function emptyState() {
  return { active: null, retiredAt: {}, quarantine: {}, pending: null };
}

export function parseState(raw, chains) {
  if (!raw) return emptyState();
  const s = JSON.parse(raw);
  const id = (v) => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v);
  const at = (v) => Number.isSafeInteger(v) && v > 0;
  const map = (v, valid) =>
    v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.entries(v).every(([k, x]) => chains.includes(k) && valid(x));
  const activeOk =
    s?.active === null ||
    (chains.includes(s?.active?.chain) && id(s.active.id) && at(s.active.swappedAt) && validTeamId(s.active.teamId));
  const p = s?.pending;
  const pendingOk =
    p === null ||
    (chains.includes(p?.chain) &&
      p.chain !== s.active?.chain &&
      id(p.id) &&
      id(p.previousId) &&
      ["activate", "prove", "repair", "spare", "swap"].includes(p.mode) &&
      typeof p.ready === "boolean" &&
      (p.mode === "activate"
        ? s.active === null && p.id === p.previousId
        : (p.mode === "prove" ? s.active === null : s.active !== null) && p.id !== p.previousId));
  const repair = s?.repair;
  const repairOk =
    repair === undefined ||
    (s.active &&
      chains.includes(repair?.chain) &&
      repair.chain !== s.active.chain &&
      Object.hasOwn(s.quarantine ?? {}, repair.chain) &&
      id(repair.id) &&
      (repair.witness === null ||
        (chains.includes(repair.witness?.chain) && repair.witness.chain !== repair.chain && id(repair.witness.id))));
  if (
    !activeOk ||
    !pendingOk ||
    !repairOk ||
    (p?.mode === "prove" && p.chain === chains[0]) ||
    (p?.mode === "repair" && (repair?.chain !== p.chain || repair.id !== p.previousId || !repair.witness)) ||
    (s.seedProof !== undefined && (!map(s.seedProof, id) || Object.keys(s.seedProof).length !== chains.length)) ||
    !map(s?.retiredAt, at) ||
    !map(s?.quarantine, (v) => v === "missing" || id(v))
  ) {
    throw new Error("Invalid token rotation state");
  }
  return s;
}

// `ports` owns I/O. No POST using a refresh token can precede its durable intent,
// and a recovered intent is never allowed to POST. A ready intent may have
// exposed the candidate to consumers, so only the exact bundle can finish it.
export async function rotateSet({ config, state, bundles, activate = null, prove = false }, ports) {
  const now = ports.now();
  const save = async (next) => {
    await ports.saveState(next);
    state = next;
  };
  const base = { overdue: false, degraded: false, action: "idle" };
  const usable = (chain) => {
    const b = bundles[chain];
    return (
      b &&
      state.repair?.chain !== chain &&
      validTeamId(b.teamId) &&
      (!state.active || state.active.teamId === b.teamId) &&
      b.issuedAt <= ports.now() &&
      state.quarantine[chain] !== b.id
    );
  };
  const quarantine = async (p) => {
    const { repair, ...withoutRepair } = state;
    await save({
      ...(p.mode === "repair" ? withoutRepair : state),
      pending: null,
      quarantine: { ...state.quarantine, [p.chain]: bundles[p.chain]?.id ?? p.previousId },
    });
  };
  const isBundleValid = (b, time) => b.expiresAt - ports.now() >= time && ports.validate(b);
  const requireActiveDuringRepair = async () => {
    if (state.repair && !(await isBundleValid(bundles[state.active.chain], 0))) {
      throw new Error("Active grant failed during repair");
    }
  };
  const seedMatches = () =>
    config.chains.every((chain) => usable(chain) && state.seedProof?.[chain] === bundles[chain].id);

  if (state.active && (!usable(state.active.chain) || bundles[state.active.chain].id !== state.active.id)) {
    throw new Error("Active chain bundle does not match the journal; refusing to refresh or write targets");
  }
  if (state.active) {
    const missing = config.chains.filter(
      (chain) =>
        chain !== state.active.chain &&
        chain !== state.pending?.chain &&
        !bundles[chain] &&
        !Object.hasOwn(state.quarantine, chain),
    );
    if (missing.length)
      await save({
        ...state,
        quarantine: { ...state.quarantine, ...Object.fromEntries(missing.map((chain) => [chain, "missing"])) },
      });
  }

  async function finish(p, b) {
    await requireActiveDuringRepair();
    const mustKeepIntent = p.mode === "activate" || (p.ready && ["spare", "swap"].includes(p.mode));
    if (b?.id !== p.id || !validTeamId(b.teamId) || (state.active && state.active.teamId !== b.teamId)) {
      if (mustKeepIntent) throw new Error("Journaled target bundle is missing; refusing all writes");
      await quarantine(p);
      return "chain quarantined after an uncertain refresh";
    }
    if (b.expiresAt - ports.now() < (["spare", "repair"].includes(p.mode) ? HOUR : 15 * DAY)) {
      if (mustKeepIntent) throw new Error("Journaled target bundle has too little life remaining");
      await quarantine(p);
      return "chain quarantined after a stale refresh";
    }
    if (!(await ports.validate(b))) {
      if (mustKeepIntent) throw new Error("Journaled target bundle failed account or exact-scope validation");
      await quarantine(p);
      return "chain quarantined after account or exact-scope refusal";
    }
    if (!p.ready) {
      p = { ...p, ready: true };
      await save({ ...state, pending: p });
    }
    const { [p.chain]: _unused, ...quarantineState } = state.quarantine;
    if (p.mode === "prove") {
      const valid = (
        await Promise.all(
          config.chains.map((chain) => {
            const candidate = bundles[chain];
            return usable(chain) && candidate.teamId === b.teamId && isBundleValid(candidate, 27 * DAY);
          }),
        )
      ).every(Boolean);
      if (!valid) {
        await save({ ...state, pending: null });
        return "seed proof failed; all grants must still validate";
      }
      const seedProof = Object.fromEntries(config.chains.map((chain) => [chain, bundles[chain].id]));
      await save({ ...state, pending: null, quarantine: quarantineState, seedProof });
      return "seed chain independence proved";
    }
    const repair = state.repair;
    if (p.mode === "repair") {
      const witness = bundles[repair?.witness?.chain];
      if (!witness || witness.id !== repair.witness.id || !(await isBundleValid(witness, HOUR))) {
        await quarantine(p);
        return "repaired chain quarantined; its witness failed validation";
      }
      const { repair: _repair, ...rest } = state;
      await save({ ...rest, pending: null, quarantine: quarantineState });
      return "repaired chain proved";
    }
    const repaired = repair && bundles[repair.chain];
    const nextRepair =
      repair && !repair.witness && repaired?.id === repair.id
        ? { ...repair, witness: { chain: p.chain, id: b.id } }
        : repair;
    const repairState = nextRepair ? { repair: nextRepair } : {};
    if (p.mode === "spare") {
      await save({ ...state, ...repairState, pending: null, quarantine: quarantineState });
      return "spare refreshed";
    }
    for (const target of config.targets) await ports.writeTarget(target, b.accessToken);
    const swappedAt = ports.now();
    await save({
      active: { chain: p.chain, id: b.id, teamId: b.teamId, swappedAt },
      retiredAt: state.active ? { ...state.retiredAt, [state.active.chain]: swappedAt } : state.retiredAt,
      quarantine: quarantineState,
      pending: null,
      ...repairState,
    });
    return p.mode === "activate" ? "activated" : "swapped";
  }

  async function refreshChain(chain, mode) {
    const previous = bundles[chain];
    const p = { chain, id: (ports.newId ?? randomUUID)(), previousId: previous.id, mode, ready: false };
    await requireActiveDuringRepair();
    await save({ ...state, pending: p });
    // A later run only compares the bundle ID. It never repeats an uncertain refresh.
    let fresh;
    try {
      fresh = await ports.refresh(previous, p.id);
    } catch (error) {
      await requireActiveDuringRepair();
      throw error;
    }
    await ports.saveBundle(chain, fresh);
    bundles = { ...bundles, [chain]: fresh };
    return finish(p, fresh);
  }

  let action = base.action;
  if (state.pending) {
    if ((prove && state.pending.mode !== "prove") || (activate && state.pending.mode !== "activate")) {
      throw new Error("Complete the journaled operation first");
    }
    action = await finish(state.pending, bundles[state.pending.chain]);
  } else if (!state.active && prove) {
    if (!config.chains.every(usable)) throw new Error("Seed proof needs every configured chain seeded");
    action = seedMatches() ? "seed chain independence already proved" : await refreshChain(config.chains[1], "prove");
  } else if (!state.active && activate) {
    if (!config.chains.includes(activate) || !config.chains.every(usable)) {
      throw new Error("Activation needs every configured chain seeded");
    }
    if (!seedMatches()) throw new Error("Activation requires seed proof of these exact bundles");
    const b = bundles[activate];
    if (b.expiresAt - now < 27 * DAY) throw new Error("Activate a freshly seeded chain");
    for (const chain of config.chains) {
      if (
        bundles[chain].teamId !== b.teamId ||
        bundles[chain].expiresAt - now < 27 * DAY ||
        !(await ports.validate(bundles[chain]))
      ) {
        throw new Error("Activation requires a fresh, validated bundle for every chain");
      }
    }
    const p = { chain: activate, mode: "activate", previousId: b.id, id: b.id, ready: false };
    await save({ ...state, pending: p });
    action = await finish(p, b);
  } else if (prove) {
    action = "already activated";
  } else if (state.active) {
    const due = now - state.active.swappedAt >= config.swapDays * DAY;
    async function tryRepair() {
      const repair = state.repair;
      if (!repair?.witness || bundles[repair.chain]?.id !== repair.id) return;
      const witness = bundles[repair.witness.chain];
      if (witness?.id === repair.witness.id && usable(repair.witness.chain)) {
        action = await refreshChain(repair.chain, "repair");
      } else {
        await save({ ...state, repair: { ...repair, witness: null } });
      }
    }
    if (!due) await tryRepair();
    const candidates = config.chains
      .filter((chain) => chain !== state.active.chain && usable(chain))
      .sort((a, b) => bundles[a].issuedAt - bundles[b].issuedAt);
    for (const chain of candidates) {
      if (action !== "idle") break;
      const b = bundles[chain];
      const repair = state.repair;
      const needsWitness = repair && bundles[repair.chain]?.id === repair.id && !repair.witness;
      if (!due && !needsWitness && now - b.issuedAt < config.spareDays * DAY) break;
      const retired = state.retiredAt[chain];
      if (retired && (now - retired < RETIRED_GRACE || !(await ports.isRetiredSafe(retired)))) continue;
      action = await refreshChain(chain, due ? "swap" : "spare");
      break;
    }
    if (action === "idle" && due) {
      await tryRepair();
      if (action === "idle") action = "swap blocked; no safe idle chain";
    }
  }

  if (!state.active) {
    return {
      ...base,
      action,
      degraded: !["idle", "seed chain independence proved", "seed chain independence already proved"].includes(action),
    };
  }
  return {
    action,
    overdue: ports.now() - state.active.swappedAt >= config.overdueDays * DAY,
    degraded: config.chains.some((chain) => !usable(chain) || ports.now() - bundles[chain].issuedAt >= 24 * DAY),
  };
}
