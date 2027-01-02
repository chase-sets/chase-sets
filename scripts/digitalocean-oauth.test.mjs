import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { proveCandidate, provesRefreshedCredentials } from "./digitalocean-deploy-token-proof.mjs";
import { authorizationCode, seedSets } from "./digitalocean-oauth-authorize.mjs";
import {
  authorizeUrl,
  checkScopes,
  clientFingerprint,
  createDigitalOceanOauth,
  rotationData,
  setConfig,
} from "./digitalocean-oauth.mjs";
import {
  CANDIDATE_NAME,
  PROOF_WORKFLOW,
  provesDeployCandidate,
  provesDnsSecretApply,
  provesSeedRun,
  REPOSITORY,
  rotationGithub,
  runGh,
} from "./digitalocean-rotation-github.mjs";
import { emptyState } from "./digitalocean-token-refresh.mjs";

const CLIENT = { clientId: "test_client", clientSecret: "SENTINEL_CLIENT_SECRET" };
const TOKEN = "doo_v1_SENTINEL_ACCESS";
const REFRESH = "dor_v1_SENTINEL_REFRESH";
const TEAM = rotationData.teamId;
const CODE = "SENTINEL_AUTHORIZATION_CODE";
const STATE = "only-the-generated-state";
const HOST = "127.0.0.1:38682";

it("requires the loopback callback, one exact state and one code", () => {
  expect(authorizationCode("GET", HOST, `/callback?state=${STATE}&code=${CODE}`, STATE)).toBe(CODE);
  for (const [method, host, target] of [
    ["POST", HOST, `/callback?state=${STATE}&code=${CODE}`],
    ["GET", "localhost:38682", `/callback?state=${STATE}&code=${CODE}`],
    ["GET", HOST, `/bad?state=${STATE}&code=${CODE}`],
    ["GET", HOST, `/callback?state=not-matching&code=${CODE}`],
    ["GET", HOST, `/callback?state=${STATE}&state=${STATE}&code=${CODE}`],
    ["GET", HOST, `/callback?state=${STATE}&code=${CODE}&code=${CODE}`],
    ["GET", HOST, `/callback?state=${STATE}&error=invalid_scope&code=${CODE}`],
  ])
    expect(authorizationCode(method, host, target, STATE)).toBeNull();
  const authorize = { clientId: CLIENT.clientId, state: STATE, challenge: "pkce" };
  expect(new URL(authorizeUrl({ ...authorize, scopes: ["account:read"] })).searchParams.get("redirect_uri")).toBe(
    "http://127.0.0.1:38682/callback",
  );
  expect(
    new URL(authorizeUrl({ ...authorize, scopes: ["account:read", "database:read"] })).searchParams.get("scope"),
  ).toBe("account:read database:read");
  expect(authorizeUrl({ ...authorize, scopes: ["account:read"] })).not.toContain(CLIENT.clientSecret);
});

it("requests and requires DigitalOcean's documented companion scopes without widening REGISTRY", () => {
  // The per-scope Required Scopes tables in DigitalOcean's API scope reference.
  const common = ["actions:read", "regions:read", "sizes:read"];
  const droplet = [...common, "droplet:read", "image:read", "snapshot:read"];
  const requirements = {
    READONLY: [...droplet, "tag:read", "vpc:read"],
    DEPLOY: [
      ...droplet,
      "database:view_credentials",
      "spaces:read",
      "tag:create",
      "tag:delete",
      "tag:read",
      "vpc:read",
    ],
    SPACES_KEYS: [...common, "spaces:read"],
  };
  for (const [set, required] of Object.entries(requirements)) {
    const scopes = Object.keys(rotationData.sets[set].scopes);
    expect(scopes).toEqual(expect.arrayContaining(required));
    const url = new URL(authorizeUrl({ clientId: CLIENT.clientId, state: STATE, challenge: "pkce", scopes }));
    const granted = url.searchParams.get("scope").split(" ");
    expect(checkScopes(granted, scopes)).toEqual({ ok: true, missing: [], extra: [] });
    expect(
      checkScopes(
        granted.filter((scope) => !required.includes(scope)),
        scopes,
      ),
    ).toMatchObject({
      ok: false,
      missing: [...required].sort(),
    });
  }
  expect(Object.keys(setConfig("READONLY").scopes)).not.toContain("database:view_credentials");
  expect(Object.keys(setConfig("REGISTRY").scopes).sort()).toEqual([
    "account:read",
    "registry:delete",
    "registry:read",
    "registry:update",
  ]);
});

it("sends credentials only in request bodies or the intended bearer header, and checks exact scope", async () => {
  const scopes = ["account:read", "database:read"];
  const response = {
    bearer: "bearer",
    expires_in: 2592000,
    access_token: TOKEN,
    refresh_token: REFRESH,
    scope: scopes.join(" "),
  };
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(Response.json(response))
    .mockResolvedValueOnce(
      Response.json({
        ...response,
        bearer: undefined,
        token_type: "Bearer",
        access_token: `${TOKEN}_NEXT`,
        refresh_token: `${REFRESH}_NEXT`,
        scope: undefined,
      }),
    )
    .mockResolvedValueOnce(Response.json({ account: { team: { uuid: TEAM } } }))
    .mockResolvedValueOnce(Response.json({ scope: scopes }));
  const oauth = createDigitalOceanOauth({ ...CLIENT, fetchImpl });
  const old = await oauth.exchange(randomUUID(), CODE, "pkce-verifier");
  const next = await oauth.refresh(old, randomUUID());
  await expect(oauth.validate(next, scopes)).resolves.toEqual({ ok: true, missing: [], extra: [], teamId: TEAM });
  const [[exchangeUrl, exchange], [refreshUrl, refresh], [accountUrl, account], [infoUrl, info]] = fetchImpl.mock.calls;
  expect(exchangeUrl).toBe("https://cloud.digitalocean.com/v1/oauth/token");
  expect(refreshUrl).toBe(exchangeUrl);
  expect(exchange.body.get("code")).toBe(CODE);
  expect(exchange.body.get("code_verifier")).toBe("pkce-verifier");
  expect(refresh.body.get("client_secret")).toBe(CLIENT.clientSecret);
  expect(refresh.body.get("refresh_token")).toBe(REFRESH);
  expect(accountUrl).toBe("https://api.digitalocean.com/v2/account");
  expect(infoUrl).toBe("https://cloud.digitalocean.com/v1/oauth/token/info");
  expect(account.headers.Authorization).toBe(`Bearer ${TOKEN}_NEXT`);
  expect(info.headers.Authorization).toBe(account.headers.Authorization);
  expect(fetchImpl.mock.calls.every(([, options]) => options.redirect === "error")).toBe(true);
  expect(checkScopes(["account:read", "write", TOKEN], scopes)).toEqual({
    ok: false,
    missing: ["database:read"],
    extra: ["[unrecognized scope]", "write"],
  });
  await expect(
    createDigitalOceanOauth({
      ...CLIENT,
      fetchImpl: async () => {
        throw new Error(TOKEN + REFRESH + CLIENT.clientSecret);
      },
    }).exchange(randomUUID(), CODE, "secret-verifier"),
  ).rejects.toThrow(/^DigitalOcean OAuth request did not complete$/);
});

it.each([
  ["bearer", "token_type/bearer"],
  ["expires_in", "expires_in"],
  ["access_token", "access_token"],
  ["refresh_token", "refresh_token"],
])("names the invalid response field %s without exposing its value", async (field, message) => {
  const oauth = createDigitalOceanOauth({
    ...CLIENT,
    fetchImpl: async () =>
      Response.json({
        bearer: "bearer",
        expires_in: 2_592_000,
        access_token: TOKEN,
        refresh_token: REFRESH,
        [field]: "private-response-sentinel",
      }),
  });
  await expect(oauth.exchange(randomUUID(), CODE, "test-verifier")).rejects.toThrow(
    new RegExp(`^DigitalOcean OAuth response: ${message} [a-z-0-9 ]+$`, "i"),
  );
});

it("consents to A then B, refreshes B, then refuses to write any READONLY grant if A was invalidated", async () => {
  const trace = [];
  const good = { ok: true, missing: [], extra: [], teamId: TEAM };
  const saveBundle = vi.fn();
  const saveClient = vi.fn();
  await expect(
    seedSets(
      { sets: ["READONLY"], client: CLIENT },
      {
        github: {
          configuredSecrets: async () => new Set(),
          readClientFingerprint: async () => undefined,
          readState: async () => emptyState(),
          saveBundle,
          saveClient,
        },
        oauth: {
          exchange: async (_, code) => ({ accessToken: code }),
          refresh: async (b) => {
            trace.push(`refresh:${b.accessToken}`);
            return { accessToken: "B-new" };
          },
          validate: async (b, scopes) => {
            expect(scopes).toEqual(Object.keys(setConfig("READONLY").scopes));
            trace.push(`read:${b.accessToken}`);
            return b.accessToken === "A" && trace.includes("refresh:B") ? { ...good, ok: false } : good;
          },
        },
        consent: async ({ set, chain }) => {
          trace.push(`consent:${set}/${chain}`);
          return { code: chain, verifier: "fake" };
        },
      },
    ),
  ).rejects.toThrow(/READONLY\/A: grant refused/);
  expect(trace).toEqual([
    "consent:READONLY/A",
    "read:A",
    "consent:READONLY/B",
    "read:B",
    "refresh:B",
    "read:B-new",
    "read:A",
  ]);
  expect(saveBundle).not.toHaveBeenCalled();
  expect(saveClient).not.toHaveBeenCalled();
});

it.each([false, true])("proves earlier refresh grants after all consents (lost earlier grant: %s)", async (lost) => {
  const consent = vi.fn(async ({ chain }) => ({ code: chain, verifier: "fake" }));
  const saveBundle = vi.fn();
  const github = {
    configuredSecrets: async () => new Set(["DIGITALOCEAN_OAUTH_CLIENT"]),
    readClientFingerprint: async () => clientFingerprint(CLIENT),
    readState: async () => emptyState(),
    saveBundle,
    saveClient: vi.fn(),
    saveClientFingerprint: vi.fn(),
  };
  const oauth = {
    exchange: async (_, code) => ({ accessToken: code, refreshToken: `${code}0` }),
    validate: async () => ({ ok: true, teamId: TEAM }),
    refresh: vi.fn(async (previous) => {
      if (previous.refreshToken === "A0") {
        expect(consent.mock.calls.map(([args]) => args.chain)).toEqual(["A", "B", "C"]);
        if (lost) throw new Error("A refresh invalidated by C");
      }
      return { accessToken: previous.accessToken, refreshToken: `${previous.refreshToken}x` };
    }),
  };
  const seeding = seedSets({ sets: ["READONLY"], client: CLIENT }, { github, oauth, consent });
  if (lost) {
    await expect(seeding).rejects.toThrow("A refresh invalidated by C");
    expect(saveBundle).not.toHaveBeenCalled();
  } else {
    await seeding;
    expect(oauth.refresh.mock.calls.map(([old]) => old.refreshToken)).toEqual(["B0", "C0", "A0", "B0x"]);
    expect(saveBundle.mock.calls.map(([, chain, bundle]) => [chain, bundle.refreshToken])).toEqual([
      ["A", "A0x"],
      ["B", "B0xx"],
      ["C", "C0x"],
    ]);
  }
  expect(github.saveClient).not.toHaveBeenCalled();
});

it.each([false, true])("proves earlier sets after the last consent (later consent revokes: %s)", async (lost) => {
  const issued = new Set();
  const live = new Set();
  const saved = new Map();
  const settled = vi.fn(async (previous, id) => {
    if (!live.delete(previous.id)) throw new Error("Earlier set refresh invalidated");
    live.add(id);
    return { ...previous, id };
  });
  const github = {
    configuredSecrets: async () => new Set(["DIGITALOCEAN_OAUTH_CLIENT"]),
    readClientFingerprint: async () => clientFingerprint(CLIENT),
    readState: async () => emptyState(),
    saveBundle: vi.fn(async (set, chain, value) => {
      expect(live.has(value.id)).toBe(true);
      expect(issued.size).toBe(6);
      saved.set(`${set}/${chain}`, value.id);
    }),
  };
  const run = seedSets(
    { sets: ["READONLY", "REGISTRY"], client: CLIENT },
    {
      github,
      consent: async ({ set, chain }) => {
        const code = `${set}/${chain}`;
        issued.add(code);
        if (lost && code === "REGISTRY/C") {
          const earlier = settled.mock.results.find((_, idx) => settled.mock.calls[idx][0].name === "READONLY/A");
          live.delete((await earlier.value).id);
        }
        return { code, verifier: "fake" };
      },
      oauth: {
        exchange: async (id, name) => {
          live.add(id);
          return { id, name };
        },
        refresh: settled,
        validate: async () => ({ ok: true, teamId: TEAM }),
      },
    },
  );
  if (lost) {
    await expect(run).rejects.toThrow("Earlier set refresh invalidated");
    expect(github.saveBundle).not.toHaveBeenCalled();
  } else {
    await run;
    expect(saved.size).toBe(6);
    expect(settled.mock.calls.map(([value]) => value.name).slice(-3)).toEqual([
      "READONLY/A",
      "READONLY/B",
      "READONLY/C",
    ]);
    expect([...saved.values()]).toEqual(expect.arrayContaining([...live]));
    expect(live.size).toBe(6);
  }
});

it.each(["active", "pending"])("checks a later set's %s journal before the first consent", async (kind) => {
  const consent = vi.fn();
  await expect(
    seedSets(
      { sets: ["READONLY", "DEPLOY"], client: CLIENT },
      {
        github: {
          configuredSecrets: async () => new Set(),
          readClientFingerprint: async () => undefined,
          readState: async (set) => ({ ...emptyState(), ...(set === "DEPLOY" ? { [kind]: {} } : {}) }),
        },
        consent,
      },
    ),
  ).rejects.toThrow(/DEPLOY: rotation is already active or pending/);
  expect(consent).not.toHaveBeenCalled();
});

it("journals a repaired grant before storing it without clearing quarantine", async () => {
  const state = { ...emptyState(), active: { chain: "A", teamId: TEAM }, quarantine: { B: "missing" } };
  const saveState = vi.fn();
  const saveBundle = vi.fn(async (set, chain, b) => {
    expect(saveState).toHaveBeenCalledWith(set, { ...state, repair: { chain, id: b.id, witness: null } });
  });
  await seedSets(
    { sets: ["READONLY"], client: CLIENT, repairChain: "B" },
    {
      github: {
        configuredSecrets: async () => new Set(["DIGITALOCEAN_OAUTH_CLIENT"]),
        readClientFingerprint: async () => clientFingerprint(CLIENT),
        readState: async () => state,
        saveState,
        saveBundle,
      },
      consent: async () => ({ code: "B", verifier: "fake" }),
      oauth: {
        exchange: async (id) => ({ id }),
        validate: async () => ({ ok: true, teamId: TEAM }),
      },
    },
  );
  expect(saveBundle).toHaveBeenCalledOnce();
});

it.each([undefined, clientFingerprint({ ...CLIENT, clientSecret: "different_secret" })])(
  "refuses an unverifiable installed client before consent",
  async (pin) => {
    const consent = vi.fn();
    await expect(
      seedSets(
        { sets: ["READONLY"], client: CLIENT },
        {
          consent,
          github: {
            configuredSecrets: async () => new Set(["DIGITALOCEAN_OAUTH_CLIENT"]),
            readClientFingerprint: async () => pin,
          },
        },
      ),
    ).rejects.toThrow(/client does not match/);
    expect(consent).not.toHaveBeenCalled();
  },
);

it("rejects the wrong DigitalOcean team even when account access and all scopes match", async () => {
  const other = "3f3f45679a0bc1234567890abcdef123456789ab";
  const fetchImpl = vi.fn(async () => Response.json({ account: { team: { uuid: other } } }));
  const oauth = createDigitalOceanOauth({ ...CLIENT, fetchImpl });
  await expect(
    oauth.validate({ clientId: CLIENT.clientId, accessToken: TOKEN, teamId: TEAM, scope: "account:read" }, [
      "account:read",
    ]),
  ).resolves.toMatchObject({ ok: false });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("passes each candidate by stdin only and never writes the refresh secret into release or proof environments", async () => {
  const gh = vi.fn(async () => "");
  await rotationGithub(gh).saveDeployCandidate({ id: "nonce", accessToken: TOKEN, refreshToken: REFRESH });
  expect(gh.mock.calls.map(([, json]) => JSON.parse(json))).toEqual(
    Array.from({ length: 2 }, () => ({ id: "nonce", accessToken: TOKEN })),
  );
  expect(gh.mock.calls.map(([args]) => args.at(-1))).toEqual(["staging", "production"]);

  const spawnImpl = vi.fn((_, args, options) => {
    expect(args.join(" ")).not.toContain(TOKEN);
    expect(JSON.stringify(options.env)).not.toContain(REFRESH);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on("data", (value) => expect(String(value)).toBe(TOKEN));
    child.stdin.on("finish", () => child.emit("close", 1));
    return child;
  });
  await expect(
    runGh(["secret", "set", "EXAMPLE"], TOKEN, { DIGITALOCEAN_OAUTH_PRIVATE: REFRESH }, spawnImpl),
  ).rejects.toThrow(/^GitHub CLI request failed$/);
});

function proofFixture() {
  const at = "2027-01-03T12:00:00Z";
  const id = randomUUID();
  const success = { conclusion: "success" };
  return {
    candidate: { id, issuedAt: Date.parse(at) - 1 },
    run: {
      path: `.github/workflows/${PROOF_WORKFLOW}`,
      repository: { full_name: REPOSITORY },
      head_repository: { full_name: REPOSITORY },
      head_branch: "main",
      run_attempt: 1,
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      created_at: at,
      display_title: `DigitalOcean DEPLOY proof ${id}`,
    },
    jobs: [
      { name: "Proof staging", ...success, steps: [{ name: "Prove candidate read access", ...success }] },
      {
        name: "Proof production",
        ...success,
        steps: [
          { name: "Prove candidate read access", ...success },
          { name: "Verify production drift reads", ...success },
        ],
      },
    ],
  };
}

it("installs doctl without authenticating and lends the candidate only to its main-only proof step", () => {
  const workflow = parseYaml(readFileSync(new URL(`../.github/workflows/${PROOF_WORKFLOW}`, import.meta.url), "utf8"));
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  const proof = workflow.jobs.proof;
  expect(proof.if).toContain("github.ref == 'refs/heads/main'");
  expect(proof.strategy.matrix.target).toEqual(["staging", "production"]);
  expect(proof.steps.find((s) => s.uses?.startsWith("digitalocean/action-doctl@")).with).toEqual({
    version: "2.19.0",
    no_auth: "true",
  });
  const uses = proof.steps.filter((s) => JSON.stringify(s).includes(`secrets.${CANDIDATE_NAME}`));
  expect(uses.map((s) => s.name)).toEqual(["Prove candidate read access"]);
});

it("binds proof to the exact candidate, first main attempt and successful read steps", () => {
  const { run, jobs, candidate } = proofFixture();
  expect(provesDeployCandidate(run, jobs, candidate)).toBe(true);
  expect(provesDeployCandidate(run, jobs, { ...candidate, id: randomUUID() })).toBe(false);
  expect(provesDeployCandidate(run, jobs, { ...candidate, issuedAt: Date.parse(run.created_at) + 1 })).toBe(false);
  for (const other of [
    { path: ".github/workflows/untrusted.yml" },
    { head_branch: "another" },
    { run_attempt: 2 },
    { event: "pull_request" },
    { head_repository: { full_name: "fork/chase-sets" } },
    { conclusion: "failure" },
  ])
    expect(provesDeployCandidate({ ...run, ...other }, jobs, candidate)).toBe(false);
  for (const job of jobs)
    for (const step of job.steps) {
      step.conclusion = "skipped";
      expect(provesDeployCandidate(run, jobs, candidate)).toBe(false);
      step.conclusion = "success";
    }
});

it("requires both actual post-retirement DNS apply steps, not a skipped or stale release", () => {
  const retired = Date.parse("2027-01-03T00:00:00Z");
  const job = (name, step) => ({
    name,
    conclusion: "success",
    started_at: "2027-01-03T08:00:00Z",
    steps: [{ name: step, conclusion: "success", started_at: "2027-01-03T08:05:00Z" }],
  });
  const jobs = [
    job("Deploy Staging", "Converge staging preview DNS-01 token and renewal"),
    job("Deploy Production", "Install production DOKS ingress and certificate add-ons"),
  ];
  expect(provesDnsSecretApply(jobs, retired)).toBe(true);
  expect(provesDnsSecretApply(jobs, retired + 3 * 3_600_000)).toBe(false);
  jobs[0].steps[0].conclusion = "skipped";
  expect(provesDnsSecretApply(jobs, retired)).toBe(false);
});

it("runs only bounded read commands with proof credentials in child environments", async () => {
  const id = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "rotation-proof-test-"));
  const env = {
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `${REPOSITORY}/.github/workflows/${PROOF_WORKFLOW}@refs/heads/main`,
    TARGET_ENVIRONMENT: "staging",
    CANDIDATE_ID: id,
    [CANDIDATE_NAME]: JSON.stringify({ id, accessToken: TOKEN }),
    DIGITALOCEAN_ACCESS_TOKEN: "live-SENTINEL-PAT",
    RUNNER_TEMP: dir,
    AWS_ACCESS_KEY_ID: "fake",
    AWS_SECRET_ACCESS_KEY: "fake-backend",
    GH_TOKEN: "not-in-child-env",
  };
  const config = {
    "current-context": "context",
    contexts: [{ name: "context", context: { cluster: "cluster", user: "user" } }],
    clusters: [{ name: "cluster", cluster: { server: "https://kube.example" } }],
    users: [{ name: "user", user: { token: "private-kubeconfig-data" } }],
  };
  const fixture = refreshedCredentialFixture();
  let planExit = 0;
  let rawPassword = "private-user-pw";
  let rawUri = "postgresql://admin:private-admin@db.example/db";
  const fetchImpl = vi.fn(async (url, options) => {
    const base = "https://api.digitalocean.com/v2/databases/deadbeef-dead-beef-dead-beefdeadbeef";
    expect(options.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    expect(options.redirect).toBe("error");
    if (url === base)
      return Response.json({
        database: {
          id: base.split("/").at(-1),
          connection: { user: "admin", password: "private-admin", uri: rawUri },
        },
      });
    if (url === `${base}/users?per_page=200`)
      return Response.json({
        users: [
          { name: "user", password: rawPassword },
          { name: "listener", password: "private-listener" },
        ],
      });
    if (url === `${base}/pools?per_page=200`) return Response.json({ pools: [{ name: "pool", user: "user" }] });
    throw new Error("Unexpected provider endpoint");
  });
  const execute = vi.fn(async (command, [verb]) => ({
    code: verb === "plan" ? planExit : 0,
    stdout:
      command === "ruby"
        ? JSON.stringify(config)
        : verb === "show"
          ? JSON.stringify(fixture)
          : "private-kubeconfig-data",
  }));
  const write = vi.fn();
  try {
    const ports = { execute, write, fetchImpl };
    await expect(proveCandidate({ ...env, CANDIDATE_ID: randomUUID() }, ports)).rejects.toThrow(/nonce/);
    expect(execute).not.toHaveBeenCalled();
    config.users[0].user = {};
    await expect(proveCandidate(env, ports)).rejects.toThrow(/missing cluster, context, or auth/);
    config.users[0].user = { token: "private-kubeconfig-data" };
    planExit = 2;
    await expect(proveCandidate(env, ports)).rejects.toThrow(/live-token plan failed \(plan not a no-op\)/);
    planExit = 0;
    rawPassword = "";
    await expect(proveCandidate(env, ports)).rejects.toThrow(/API omitted a credential/);
    rawPassword = "private-user-pw";
    rawUri = "postgresql://admin@db.example/db";
    await expect(proveCandidate(env, ports)).rejects.toThrow(/API omitted a credential/);
    rawUri = "postgresql://admin:private-admin@db.example/db";
    execute.mockClear();
    await proveCandidate(env, ports);
    expect(execute.mock.calls.map(([command, [verb]]) => [command, verb])).toEqual([
      ["doctl", "kubernetes"],
      ["ruby", "-rjson"],
      ["doctl", "registry"],
      ["terraform", "init"],
      ["terraform", "plan"],
      ["terraform", "plan"],
      ["terraform", "show"],
      ["terraform", "init"],
      ["terraform", "plan"],
      ["terraform", "plan"],
    ]);
    expect(execute.mock.calls[4][1]).toEqual(["plan", "-input=false", "-lock=false", "-detailed-exitcode"]);
    for (const [live, candidate] of [
      [4, 5],
      [8, 9],
    ]) {
      expect(execute.mock.calls[live][2].env.TF_VAR_digitalocean_token).toBe(env.DIGITALOCEAN_ACCESS_TOKEN);
      expect(execute.mock.calls[candidate][2].env.TF_VAR_digitalocean_token).toBe(TOKEN);
      expect(execute.mock.calls[candidate][1].slice(0, -1)).toEqual(execute.mock.calls[live][1]);
      expect(execute.mock.calls[candidate][1].at(-1)).toMatch(/^-out=/);
    }
    expect(execute.mock.calls[6][1].slice(0, 2)).toEqual(["show", "-json"]);
    expect(
      execute.mock.calls.every(
        ([, args, options]) => !args.join(" ").includes(TOKEN) && !options.env.GH_TOKEN && options.timeout > 0,
      ),
    ).toBe(true);
    expect(execute.mock.calls[0][2].env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(write.mock.calls.flat().join(" ")).not.toMatch(/SENTINEL|private-/);
    expect(write).toHaveBeenCalledWith(
      "Refreshed database credentials present: clusters=1, users=1, wake listeners=1, pools=1",
    );
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rmdir(dir);
  }
});

function refreshedCredentialFixture() {
  const managed = (type, name, values) => ({
    mode: "managed",
    type: `digitalocean_database_${type}`,
    name,
    index: "a",
    values,
  });
  const resources = [
    managed("cluster", "postgres", {
      id: "deadbeef-dead-beef-dead-beefdeadbeef",
      password: "private-cluster-pw",
      uri: "postgresql://admin:private-cluster-pw@db.example/db",
    }),
    managed("user", "contexts", { password: "private-user-pw", name: "user" }),
    managed("user", "wake_listeners", { password: "private-listener-pw", name: "listener" }),
    managed("connection_pool", "contexts", { password: "", user: "user", name: "pool" }),
  ];
  return {
    prior_state: { values: { root_module: { resources } } },
    planned_values: { root_module: { resources: structuredClone(resources) } },
  };
}

it.each([
  [0, "password"],
  [0, "uri"],
  [1, "password"],
  [2, "password"],
  [3, "user"],
])("rejects a missing refreshed credential at resource %i field %s even if planned values show it", (i, key) => {
  const plan = refreshedCredentialFixture();
  delete plan.prior_state.values.root_module.resources[i].values[key];
  expect(() => provesRefreshedCredentials(plan)).toThrow("refreshed credential check failed");
});

it.each(["postgresql://admin:@db.example/db", "postgresql://admin@db.example/db", "not-a-uri"])(
  "rejects a cluster URI without a password even when a separate cluster password exists: %s",
  (uri) => {
    const plan = refreshedCredentialFixture();
    plan.prior_state.values.root_module.resources[0].values.uri = uri;
    expect(() => provesRefreshedCredentials(plan)).toThrow("refreshed credential check failed");
  },
);

it("recognizes only a successful first attempt of the whole main seed proof", () => {
  const run = {
    path: ".github/workflows/platform-digitalocean-token-refresh.yml",
    repository: { full_name: REPOSITORY },
    head_repository: { full_name: REPOSITORY },
    head_branch: "main",
    run_attempt: 1,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    display_title: "DigitalOcean OAuth prove ALL",
  };
  expect(provesSeedRun(run)).toBe(true);
  for (const override of [
    { display_title: "DigitalOcean OAuth prove DEPLOY" },
    { conclusion: "failure" },
    { run_attempt: 2 },
  ]) {
    expect(provesSeedRun({ ...run, ...override })).toBe(false);
  }
});
