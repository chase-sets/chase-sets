import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseBundle, validTeamId } from "./digitalocean-token-refresh.mjs";

const OAUTH = "https://cloud.digitalocean.com/v1/oauth";
export const CALLBACK = "http://127.0.0.1:38682/callback";

export function clientFingerprint({ clientId, clientSecret }) {
  return createHash("sha256")
    .update(JSON.stringify(["chase-sets/digitalocean-oauth-client/v1", clientId, clientSecret]))
    .digest("hex");
}

export const rotationData = JSON.parse(
  readFileSync(new URL("../.github/digitalocean-oauth-scopes.json", import.meta.url), "utf8"),
);

export function setConfig(name) {
  const set = rotationData.sets[name];
  if (!Object.hasOwn(rotationData.sets, name) || !set.enabled) throw new Error("Unknown or disabled OAuth scope set");
  return {
    ...set,
    teamId: rotationData.teamId,
    swapDays: rotationData.swapDays,
    overdueDays: rotationData.overdueDays,
    spareDays: rotationData.spareDays,
  };
}

export function authorizeUrl({ clientId, state, challenge, scopes }) {
  const url = new URL(`${OAUTH}/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: CALLBACK,
    response_type: "code",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  url.searchParams.set("scope", scopes.join(" "));
  return url.href;
}

export function checkScopes(raw, expected) {
  const actual = new Set(Array.isArray(raw) ? raw : typeof raw === "string" ? raw.trim().split(/\s+/u) : []);
  actual.delete("");
  const wanted = new Set(expected);
  const missing = expected.filter((scope) => !actual.has(scope));
  const extra = [...actual]
    .filter((scope) => !wanted.has(scope))
    .map((scope) =>
      typeof scope === "string" && /^(?:read|write|[a-z_]{2,36}:[a-z_]{2,40})$/.test(scope)
        ? scope
        : "[unrecognized scope]",
    );
  return { ok: missing.length === 0 && extra.length === 0, missing, extra: [...new Set(extra)].sort() };
}

export function createDigitalOceanOauth({ clientId, clientSecret, fetchImpl = fetch, now = Date.now }) {
  if (!clientId || !clientSecret) throw new Error("OAuth client ID and secret are required");

  // No redirects, command-line secrets, raw provider errors or URLs with credentials.
  const request = async (url, init = {}) => {
    try {
      return await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new Error("DigitalOcean OAuth request did not complete");
    }
  };
  async function json(response) {
    try {
      return await response.json();
    } catch {
      throw new Error("DigitalOcean OAuth returned invalid JSON");
    }
  }
  async function token(id, values, teamId) {
    const issuedAt = now();
    const response = await request(`${OAUTH}/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...values }),
    });
    if (!response.ok) throw new Error(`DigitalOcean OAuth token request refused (HTTP ${response.status})`);
    const body = await json(response);
    if (String(body?.token_type ?? body?.bearer).toLowerCase() !== "bearer")
      throw new Error("DigitalOcean OAuth response: token_type/bearer is missing or not bearer");
    if (!Number.isSafeInteger(body.expires_in) || body.expires_in < 29 * 86_400 || body.expires_in > 31 * 86_400)
      throw new Error("DigitalOcean OAuth response: expires_in is not an integer lifetime of 29 to 31 days");
    if (typeof body.access_token !== "string" || !/^doo_v1_[A-Za-z0-9_-]+$/.test(body.access_token))
      throw new Error("DigitalOcean OAuth response: access_token is missing or not a confidential-client token");
    if (typeof body.refresh_token !== "string" || !/^dor_v1_[A-Za-z0-9_-]+$/.test(body.refresh_token))
      throw new Error("DigitalOcean OAuth response: refresh_token is missing or not a confidential-client token");
    return parseBundle(
      JSON.stringify({
        id,
        clientId,
        issuedAt,
        expiresAt: issuedAt + body.expires_in * 1000,
        accessToken: body.access_token,
        refreshToken: body.refresh_token,
        scope: body.scope,
        teamId,
      }),
    );
  }

  return {
    exchange: (id, code, verifier) =>
      token(id, {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: CALLBACK,
      }),
    async refresh(previous, id) {
      if (previous.clientId !== clientId) throw new Error("Chain belongs to a different OAuth client");
      const fresh = await token(
        id,
        { grant_type: "refresh_token", refresh_token: previous.refreshToken },
        previous.teamId,
      );
      if (fresh.refreshToken === previous.refreshToken || fresh.accessToken === previous.accessToken) {
        throw new Error("DigitalOcean OAuth did not return a new token pair");
      }
      return fresh;
    },
    async validate(bundle, expected) {
      if (bundle.clientId !== clientId) return { ok: false, missing: [], extra: [] };
      const headers = { Authorization: `Bearer ${bundle.accessToken}` };
      const account = await request("https://api.digitalocean.com/v2/account", { headers });
      if (account.status === 401 || account.status === 403) return { ok: false, missing: [], extra: [] };
      if (!account.ok) throw new Error(`DigitalOcean account check failed (HTTP ${account.status})`);
      const { account: identity } = await json(account);
      const teamId = identity?.team?.uuid;
      if (!validTeamId(teamId) || teamId !== rotationData.teamId || (bundle.teamId && bundle.teamId !== teamId))
        return { ok: false, missing: [], extra: [] };
      if (bundle.scope !== undefined) return { ...checkScopes(bundle.scope, expected), teamId };
      const info = await request(`${OAUTH}/token/info`, { headers });
      if (info.status === 401 || info.status === 403) return { ok: false, missing: [], extra: [] };
      if (!info.ok) throw new Error(`DigitalOcean OAuth scope check failed (HTTP ${info.status})`);
      const body = await json(info);
      return { ...checkScopes(body?.scope ?? body?.scopes, expected), teamId };
    },
  };
}
