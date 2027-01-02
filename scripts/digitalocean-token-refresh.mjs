import { randomUUID } from "node:crypto";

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
    const { id, clientId, issuedAt, expiresAt, accessToken, refreshToken, scope, teamId } = JSON.parse(raw);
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
      ["activate", "spare", "swap"].includes(p.mode) &&
      typeof p.ready === "boolean" &&
      (p.mode === "activate"
        ? s.active === null && p.id === p.previousId
        : s.active !== null && p.id !== p.previousId));
  if (!activeOk || !pendingOk || !map(s?.retiredAt, at) || !map(s?.quarantine, (v) => v === "missing" || id(v))) {
    throw new Error("Invalid token rotation state");
  }
  return s;
}

// `ports` owns I/O. No POST using a refresh token can precede its durable intent,
// and a recovered intent is never allowed to POST. A ready intent may have
// exposed the candidate to consumers, so only the exact bundle can finish it.
export async function rotateSet({ config, state, bundles, activate = null }, ports) {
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
      validTeamId(b.teamId) &&
      (!state.active || state.active.teamId === b.teamId) &&
      b.issuedAt <= ports.now() &&
      state.quarantine[chain] !== b.id
    );
  };
  const quarantine = async (p) => {
    await save({
      ...state,
      pending: null,
      quarantine: { ...state.quarantine, [p.chain]: bundles[p.chain]?.id ?? p.previousId },
    });
  };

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
    if (b?.id !== p.id || !validTeamId(b.teamId) || (state.active && state.active.teamId !== b.teamId)) {
      if (p.ready || p.mode === "activate") throw new Error("Journaled target bundle is missing; refusing all writes");
      await quarantine(p);
      return "chain quarantined after an uncertain refresh";
    }
    if (b.expiresAt - ports.now() < (p.mode === "spare" ? HOUR : 15 * DAY)) {
      if (p.ready || p.mode === "activate") throw new Error("Journaled target bundle has too little life remaining");
      await quarantine(p);
      return "chain quarantined after a stale refresh";
    }
    if (!(await ports.validate(b))) {
      if (p.ready || p.mode === "activate")
        throw new Error("Journaled target bundle failed account or exact-scope validation");
      await quarantine(p);
      return "chain quarantined after account or exact-scope refusal";
    }
    if (!p.ready) {
      p = { ...p, ready: true };
      await save({ ...state, pending: p });
    }
    const { [p.chain]: _unused, ...quarantineState } = state.quarantine;
    if (p.mode === "spare") {
      await save({ ...state, pending: null, quarantine: quarantineState });
      return "spare refreshed";
    }
    for (const target of config.targets) await ports.writeTarget(target, b.accessToken);
    const swappedAt = ports.now();
    await save({
      active: { chain: p.chain, id: b.id, teamId: b.teamId, swappedAt },
      retiredAt: state.active ? { ...state.retiredAt, [state.active.chain]: swappedAt } : state.retiredAt,
      quarantine: quarantineState,
      pending: null,
    });
    return p.mode === "activate" ? "activated" : "swapped";
  }

  let action = base.action;
  if (state.pending) {
    action = await finish(state.pending, bundles[state.pending.chain]);
  } else if (!state.active && activate) {
    if (!config.chains.includes(activate) || !config.chains.every(usable)) {
      throw new Error("Activation needs every configured chain seeded");
    }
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
  } else if (state.active) {
    const due = now - state.active.swappedAt >= config.swapDays * DAY;
    const candidates = config.chains
      .filter((chain) => chain !== state.active.chain && usable(chain))
      .sort((a, b) => bundles[a].issuedAt - bundles[b].issuedAt);
    for (const chain of candidates) {
      const b = bundles[chain];
      if (!due && now - b.issuedAt < config.spareDays * DAY) break;
      const retired = state.retiredAt[chain];
      if (retired && (now - retired < RETIRED_GRACE || !(await ports.isRetiredSafe(retired)))) continue;
      const p = {
        chain,
        id: (ports.newId ?? randomUUID)(),
        previousId: b.id,
        mode: due ? "swap" : "spare",
        ready: false,
      };
      await save({ ...state, pending: p });
      // Transport failure, response loss, or any interruption keeps the intent.
      // The next run compares the bundle ID and quarantines the chain if needed.
      const fresh = await ports.refresh(b, p.id);
      await ports.saveBundle(chain, fresh);
      bundles = { ...bundles, [chain]: fresh };
      action = await finish(p, fresh);
      break;
    }
    if (action === "idle" && due) action = "swap blocked; no safe idle chain";
  }

  if (!state.active) return { ...base, action, degraded: action !== "idle" };
  return {
    action,
    overdue: ports.now() - state.active.swappedAt >= config.overdueDays * DAY,
    degraded: config.chains.some((chain) => !usable(chain) || ports.now() - bundles[chain].issuedAt >= 24 * DAY),
  };
}
