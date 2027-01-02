import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  authorizeUrl,
  CALLBACK,
  clientFingerprint,
  createDigitalOceanOauth,
  rotationData,
  setConfig,
} from "./digitalocean-oauth.mjs";
import { CLIENT_NAME, rotationGithub } from "./digitalocean-rotation-github.mjs";
import { bundleName } from "./digitalocean-token-refresh.mjs";

const CALLBACK_URL = new URL(CALLBACK);

export function authorizationCode(method, host, target, state) {
  if (method !== "GET" || host !== CALLBACK_URL.host || !target?.startsWith("/callback?")) return null;
  const url = new URL(target, CALLBACK);
  const returned = url.searchParams.getAll("state");
  const codes = url.searchParams.getAll("code");
  if (
    url.origin !== CALLBACK_URL.origin ||
    url.pathname !== CALLBACK_URL.pathname ||
    url.searchParams.has("error") ||
    returned.length !== 1 ||
    codes.length !== 1 ||
    !/^[\x21-\x7E]{1,512}$/.test(codes[0])
  )
    return null;
  const actual = Buffer.from(returned[0]);
  const expected = Buffer.from(state);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? codes[0] : null;
}

export async function consent({ set, chain, config, clientId, write = console.log, timeout = 180_000 }) {
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const scopes = Object.keys(config.scopes);
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  return new Promise((resolve, reject) => {
    let received;
    let closing;
    const finish = () => {
      clearTimeout(closing);
      server.close(() => resolve({ code: received, verifier }));
      server.closeAllConnections();
    };
    const server = createServer((request, response) => {
      try {
        if (
          received &&
          request.method === "GET" &&
          request.headers.host === CALLBACK_URL.host &&
          request.url === "/done"
        ) {
          response.writeHead(200, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
          response.end("Authorization received. Return to the terminal.", finish);
          return;
        }
        const code = authorizationCode(request.method, request.headers.host, request.url, state);
        if (code && !received) {
          received = code;
          response.writeHead(303, { ...headers, Location: "/done" });
          response.end();
          // Leave the clean landing page reachable for the redirect only.
          closing = setTimeout(finish, 1000);
          clearTimeout(deadline);
          return;
        }
      } catch {
        // Never print request data or the authorization code.
      }
      response.writeHead(400, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
      response.end("Authorization not received. Return to the terminal.");
    });
    const deadline = setTimeout(() => {
      server.close();
      server.closeAllConnections();
      reject(new Error("OAuth consent timed out"));
    }, timeout);
    server.once("error", () => {
      clearTimeout(deadline);
      reject(new Error(`OAuth loopback listener could not start on port ${CALLBACK_URL.port}`));
    });
    server.listen(Number(CALLBACK_URL.port), CALLBACK_URL.hostname, () => {
      write(`${set}/${chain}`);
      const groups = Map.groupBy(scopes, (scope) => scope.split(":", 1)[0]);
      for (const [group, names] of groups) write(`${group}: ${names.join(", ")}`);
      write(`Authorize: ${authorizeUrl({ clientId, state, challenge, scopes })}`);
    });
  });
}

function hidden(label, input, stderr) {
  if (!input.isTTY) throw new Error("Use a terminal for a hidden prompt or pass --stdin");
  stderr.write(`${label}: `);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      input.off("data", consume);
      input.setRawMode(false);
      input.pause();
      stderr.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const consume = (data) => {
      for (const char of String(data)) {
        if (char === "\x03") return finish(new Error("Authorization cancelled"));
        if (char === "\r" || char === "\n") return finish();
        if (char === "\x7f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " " && value.length < 4096) value += char;
      }
    };
    input.setRawMode(true);
    input.on("data", consume);
    input.resume();
  });
}

async function readClient(input, stderr, fromStdin) {
  if (!fromStdin)
    return {
      clientId: await hidden("OAuth client ID", input, stderr),
      clientSecret: await hidden("OAuth client secret", input, stderr),
    };
  let raw = "";
  for await (const chunk of input) {
    raw += String(chunk);
    if (raw.length > 8192) throw new Error("OAuth client input is too long");
  }
  const parts = raw.replace(/\r?\n$/u, "").split(/\r?\n/u);
  if (parts.length !== 2) throw new Error("Expected client ID and client secret on two stdin lines");
  return { clientId: parts[0], clientSecret: parts[1] };
}

export async function seedSets({ sets, client, replaceUnactivated = false, repairChain = null }, ports) {
  const names = await ports.github.configuredSecrets();
  const clientExists = names.has(CLIENT_NAME);
  const savedFingerprint = await ports.github.readClientFingerprint();
  const fingerprint = clientFingerprint(client);
  if ((clientExists || savedFingerprint !== undefined) && savedFingerprint !== fingerprint) {
    throw new Error("OAuth client does not match the one registered in secret-rotation; refusing to seed");
  }
  const team = rotationData.teamId;
  const preflight = await Promise.all(
    sets.map(async (set) => {
      const config = setConfig(set);
      const state = await ports.github.readState(set, config.chains);
      if (state.pending || (state.active && !repairChain))
        throw new Error(`${set}: rotation is already active or pending`);
      if (
        repairChain &&
        (!state.active ||
          !state.quarantine[repairChain] ||
          repairChain === state.active.chain ||
          (state.repair && state.repair.chain !== repairChain))
      ) {
        throw new Error(`${set}: only a quarantined idle chain may be repaired`);
      }
      if (repairChain && state.active.teamId !== team) throw new Error(`${set}: journal is for a different team`);
      const chains = repairChain ? [repairChain] : config.chains;
      if (!repairChain && !replaceUnactivated && chains.some((chain) => names.has(bundleName(set, chain)))) {
        throw new Error(`${set}: chain already seeded; use --replace-unactivated to reseed the whole inactive set`);
      }
      return { set, config, state, chains };
    }),
  );
  const seeded = [];
  for (const { set, config, state, chains } of preflight) {
    const expected = Object.keys(config.scopes);
    const bundles = [];
    const validate = async (chain, b) => {
      const v = await ports.oauth.validate(b, expected);
      if (!v.ok)
        throw new Error(
          `${set}/${chain}: grant refused (missing: ${v.missing.join(", ") || "none"}; extra: ${v.extra.join(", ") || "none"})`,
        );
      if (v.teamId !== team) throw new Error(`${set}/${chain}: grant is for a different team`);
      return { ...b, teamId: v.teamId };
    };
    for (const chain of chains) {
      const { code, verifier } = await ports.consent({ set, chain, config, clientId: client.clientId });
      let bundle = await ports.oauth.exchange(randomUUID(), code, verifier);
      bundle = await validate(chain, bundle);
      if (bundles.length) {
        bundle = await ports.oauth.refresh(bundle, randomUUID());
        bundle = await validate(chain, bundle);
        for (const [earlier, value] of bundles) await validate(earlier, value);
      }
      bundles.push([chain, bundle]);
    }
    // Later consent or refresh might kill an earlier refresh grant without
    // immediately killing its access token. Spend and replace that grant here.
    for (const entry of bundles.slice(0, -1)) {
      const [chain, previous] = entry;
      entry[1] = await validate(chain, await ports.oauth.refresh(previous, randomUUID()));
      for (const [other, value] of bundles) if (other !== chain) await validate(other, value);
    }
    seeded.push({ set, config, state, validate, bundles });
  }
  // Only spend secrets that have not yet been stored. Prove refresh grants
  // across the sets, not just continued access after a later set's consent.
  for (const group of seeded.slice(0, -1)) {
    for (const entry of group.bundles) {
      const [chain, previous] = entry;
      entry[1] = await group.validate(chain, await ports.oauth.refresh(previous, randomUUID()));
    }
  }
  if (seeded.length > 1) {
    for (const group of seeded) {
      for (const [chain, value] of group.bundles) await group.validate(chain, value);
    }
  }
  if (!clientExists) {
    if (savedFingerprint === undefined) await ports.github.saveClientFingerprint(fingerprint);
    await ports.github.saveClient(client);
  }
  for (const { set, config, state, bundles } of seeded) {
    if (repairChain) {
      await ports.github.saveState(set, {
        ...state,
        repair: { chain: repairChain, id: bundles[0][1].id, witness: null },
      });
    }
    for (const [chain, b] of bundles) await ports.github.saveBundle(set, chain, b);
    if (config.protectDnsHandoff && !repairChain) {
      const candidate = bundles[0][1];
      await ports.github.saveDeployCandidate(candidate);
      ports.reportCandidate(candidate.id);
    }
  }
}

async function main() {
  let args;
  try {
    args = parseArgs({
      options: {
        set: { type: "string" },
        "repair-chain": { type: "string" },
        "replace-unactivated": { type: "boolean" },
        stdin: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch {
    throw new Error("Invalid options; use --help. Never supply client credentials in arguments");
  }
  if (args.help) {
    console.log(
      "Usage: pnpm run ops -- credential:do-authorize [--set READONLY|REGISTRY|DEPLOY] [--repair-chain A|B|C] [--replace-unactivated] [--stdin]",
    );
    return;
  }
  if (args["repair-chain"] && (!args.set || !setConfig(args.set).chains.includes(args["repair-chain"]))) {
    throw new Error("--repair-chain requires one set and an existing chain name");
  }
  const sets = args.set ? [args.set] : Object.keys(rotationData.sets).filter((set) => rotationData.sets[set].enabled);
  const client = await readClient(process.stdin, process.stderr, args.stdin);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(client.clientId) || !/^[A-Za-z0-9_-]{8,4096}$/.test(client.clientSecret)) {
    throw new Error("Invalid OAuth client ID or secret format");
  }
  await seedSets(
    { sets, client, replaceUnactivated: args["replace-unactivated"], repairChain: args["repair-chain"] },
    {
      github: rotationGithub(),
      oauth: createDigitalOceanOauth(client),
      consent,
      reportCandidate: (id) => console.log(`DEPLOY proof candidate ID: ${id}`),
    },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Types and errors produced by tools may contain their raw input. Only emit known diagnostics.
    const text = error?.message ?? "";
    console.error(
      /^(?:OAuth |DigitalOcean |GitHub CLI |Invalid |Expected |Use a terminal |--repair-chain |Unknown |(?:READONLY|REGISTRY|DEPLOY|SPACES_KEYS)[/:])/.test(
        text,
      )
        ? text
        : "OAuth seeding failed; no credential is shown",
    );
    process.exitCode = 1;
  });
}
