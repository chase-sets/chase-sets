import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { UCP_VERSION } from "../infrastructure/platform-runtime/ucp-contracts.ts";
import {
  createUcpProfileKeyResolver,
  createUcpRestRoutes,
  publicUcpBusinessSigningKeys,
} from "../infrastructure/platform-runtime/ucp.ts";
import { publicSigningKeys, publicSigningKeysName } from "./lib/ucp-public-signing-keys.mjs";
import {
  buildPlatformSecretBundle,
  collectPlatformSecretKeys,
  summarizePlatformSecret,
} from "./platform-kubernetes-secret.mjs";

const algorithms = { ES256: "P-256", ES384: "P-384", ES512: "P-521" };
const newKey = (namedCurve = "P-256") => generateKeyPairSync("ec", { namedCurve }).privateKey;
const privateJwk = (key) => key.export({ format: "jwk" });
/** What a key that was in use before says of itself. */
const publicJwk = (key, more = {}) => {
  const { d: _private, ...jwk } = privateJwk(key);
  return { ...jwk, kid: "merchant-before", ...more };
};
const settings = (key, { kid = "merchant-now", alg = "ES256", previous = [] } = {}) => ({
  UCP_BUSINESS_SIGNING_PRIVATE_JWK: JSON.stringify(privateJwk(key)),
  UCP_BUSINESS_SIGNING_KEY_ID: kid,
  UCP_BUSINESS_SIGNING_ALG: alg,
  UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: JSON.stringify(previous),
});
const refusal = (env) => {
  try {
    publicSigningKeys(env);
  } catch (error) {
    return error;
  }
  return null;
};

/** How the TypeScript API answers a request signed with `key` by an agent whose profile shows `keys`. */
async function asked(key, kid, keys) {
  const profile = {
    keys,
    ucp: {
      version: UCP_VERSION,
      services: {},
      payment_handlers: {},
      capabilities: { "dev.ucp.shopping.checkout": [{ version: UCP_VERSION }] },
    },
  };
  const profileResolver = async () => ({ ok: true, profile });
  const success = { ucp: { version: UCP_VERSION, status: "success" } };
  const routes = createUcpRestRoutes({
    profileResolver,
    signatureVerification: { keyResolver: createUcpProfileKeyResolver(profileResolver) },
    restHandlers: { complete_checkout: async () => success },
  });
  const path = "/checkout-sessions/checkout_1/complete";
  const body = "{}";
  const digest = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
  const created = Math.floor(Date.now() / 1_000);
  const params = `("@method" "@path" "content-digest" "idempotency-key");created=${created};keyid="${kid}"`;
  const base = [
    '"@method": POST',
    `"@path": ${path}`,
    `"content-digest": ${digest}`,
    '"idempotency-key": retry-1',
    `"@signature-params": ${params}`,
  ].join("\n");
  const answer = await routes.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "UCP-Agent": 'profile="https://platform.example/profile.json"',
      "Idempotency-Key": "retry-1",
      "Content-Digest": digest,
      "Signature-Input": `sig1=${params}`,
      Signature: `sig1=:${sign("sha256", Buffer.from(base), key).toString("base64")}:`,
    },
    body,
  });
  return { status: answer.status, body: await answer.json() };
}

describe("the public signing keys for the API's native host", () => {
  it.each(Object.entries(algorithms))("are those the TypeScript API publishes for %s", (alg, curve) => {
    const key = newKey(curve);
    const previous = [publicJwk(newKey("P-384"), { alg: "ES384", use: "sig" }), publicJwk(newKey())];
    const told = publicSigningKeys(settings(key, { alg, previous }));
    const current = { kid: "merchant-now", alg, privateJwk: privateJwk(key) };
    expect(told).toBe(JSON.stringify(publicUcpBusinessSigningKeys({ current, previousPublicJwks: previous })));
    expect(told).not.toContain(privateJwk(key).d);
  });

  it.each(Object.entries(algorithms))("prove what the private key signed with %s", async (alg, curve) => {
    const before = newKey();
    const key = newKey(curve);
    const keys = JSON.parse(publicSigningKeys(settings(key, { alg, previous: [publicJwk(before)] })));
    expect(await asked(key, "merchant-now", keys)).toMatchObject({ status: 200, body: { ucp: { status: "success" } } });
    expect((await asked(before, "merchant-before", keys)).status).toBe(200);
    // Somebody else's key under the same id.
    const forged = await asked(newKey(curve), "merchant-now", keys);
    expect(forged.status).toBe(400);
    expect(forged.body.messages[0].content).toBe("HTTP Message Signature verification failed.");
  });

  it("are none where the business signs with no key, also when it did before", () => {
    const previous = JSON.stringify([publicJwk(newKey())]);
    for (const empty of [undefined, "", " "])
      expect(
        publicSigningKeys({
          UCP_BUSINESS_SIGNING_PRIVATE_JWK: empty,
          UCP_BUSINESS_SIGNING_KEY_ID: empty,
          UCP_BUSINESS_SIGNING_ALG: "ES256",
          UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: previous,
        }),
      ).toBe("[]");
  });

  it("are refused rather than stored with anything else, without a word of what was given", () => {
    const key = newKey();
    const secret = privateJwk(key);
    const given = settings(key);
    const before = newKey();
    const earlier = (jwk) => settings(key, { previous: [publicJwk(newKey()), jwk] });
    const withPrivate = (jwk) => ({ ...given, UCP_BUSINESS_SIGNING_PRIVATE_JWK: JSON.stringify(jwk) });
    const cases = {
      "a key without an id": { ...given, UCP_BUSINESS_SIGNING_KEY_ID: " " },
      "an id without a key": { ...given, UCP_BUSINESS_SIGNING_PRIVATE_JWK: "" },
      "a key that is no JSON": { ...given, UCP_BUSINESS_SIGNING_PRIVATE_JWK: `{"d":"${secret.d}"` },
      "a public key for the private one": withPrivate(publicJwk(key)),
      "a private number of one key with the point of another": withPrivate({ ...secret, x: privateJwk(before).x }),
      "a key for another algorithm": { ...given, UCP_BUSINESS_SIGNING_ALG: "ES384" },
      "an algorithm nobody signs with": { ...given, UCP_BUSINESS_SIGNING_ALG: "HS256" },
      "a key of another type": withPrivate(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })),
      "a curve that is not used": withPrivate(privateJwk(newKey("secp256k1"))),
      "the private number as the id": { ...given, UCP_BUSINESS_SIGNING_KEY_ID: secret.d },
      "the private number as the id, written otherwise above": {
        ...withPrivate({ ...secret, d: `${secret.d}=` }),
        UCP_BUSINESS_SIGNING_KEY_ID: secret.d,
      },
      "an id that others take for an empty one": { ...given, UCP_BUSINESS_SIGNING_KEY_ID: "\u0085" },
      "previous keys that are no list": { ...given, UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: "{}" },
      "previous keys that are no JSON": { ...given, UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: "[" },
      "a previous key with its private number": earlier({ ...privateJwk(before), kid: "merchant-before" }),
      "a previous key with an empty private number": earlier(publicJwk(before, { d: "" })),
      "a previous key with a member nobody knows": earlier(publicJwk(before, { note: "kept" })),
      "a previous key without an id": earlier(publicJwk(before, { kid: undefined })),
      "a previous key for encryption": earlier(publicJwk(before, { use: "enc" })),
      "a previous key with another algorithm": earlier(publicJwk(before, { alg: "ES512" })),
      "a previous key with an algorithm of null": earlier(publicJwk(before, { alg: null })),
      "a previous key with half a character as its id": earlier(publicJwk(before, { kid: "\ud800" })),
      "a previous key that is no point of its curve": earlier(publicJwk(before, { x: "A".repeat(43) })),
      "a previous key of another type": earlier({ kty: "oct", k: "c2VjcmV0", kid: "merchant-before" }),
      "no previous key at all": earlier(null),
    };
    for (const [name, env] of Object.entries(cases)) {
      const error = refusal(env);
      expect(error, name).toBeInstanceOf(Error);
      expect(error.message, name).toMatch(/^UCP_BUSINESS_SIGNING_.*The Kubernetes Secret was not changed\.$/);
      expect(error.cause, name).toBeUndefined();
      const parts = [secret.d, secret.x, secret.y, privateJwk(before).d, "merchant-now", "merchant-before"];
      for (const part of parts) expect(error.stack.includes(part), name).toBe(false);
    }
  });
});

describe("the runtime Secret", () => {
  const stored = (secret) => Buffer.from(secret.data[publicSigningKeysName], "base64").toString();
  const staging = { deploymentEnvironment: "staging", observabilityEnabled: false };
  const envOf = (more) => ({
    ...Object.fromEntries(collectPlatformSecretKeys(undefined, { ...staging, env: {} }).map((name) => [name, ""])),
    ...more,
  });

  it("holds the public keys in staging, worked out by the release and not taken from anybody", () => {
    const key = newKey();
    const env = envOf({ ...settings(key), [publicSigningKeysName]: "given" });
    const { runtimeSecret } = buildPlatformSecretBundle({ ...staging, env });
    expect(stored(runtimeSecret)).toBe(publicSigningKeys(env));
    expect(JSON.parse(stored(runtimeSecret))).toHaveLength(1);
    expect(stored(buildPlatformSecretBundle({ ...staging, env: envOf() }).runtimeSecret)).toBe("[]");

    const summary = JSON.stringify(summarizePlatformSecret({ ...staging, env }));
    expect(summary).toContain(publicSigningKeysName);
    expect(summary).not.toContain(privateJwk(key).x);
  });

  it("leaves a container that finds none to start, as after an older release has written the Secret", () => {
    const { components } = parse(readFileSync("infrastructure/helm/platform/values.staging.yaml", "utf8"));
    const [entry] = components["platform-api"].env.filter(({ name }) => name === publicSigningKeysName);
    expect(entry).toEqual({
      name: publicSigningKeysName,
      secret: true,
      secretKey: publicSigningKeysName,
      optional: true,
    });
  });

  it("is not written when they can't be worked out", () => {
    const env = envOf({ ...settings(newKey()), UCP_BUSINESS_SIGNING_KEY_ID: "" });
    expect(() => buildPlatformSecretBundle({ ...staging, env })).toThrow("must be configured together");
  });

  it("has none in production, and a preview signs with no key, as its values say", () => {
    for (const deploymentEnvironment of ["production", "preview"])
      expect(collectPlatformSecretKeys(undefined, { deploymentEnvironment, env: {} })).not.toContain(
        publicSigningKeysName,
      );
    const { jobs } = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8"));
    const { env } = jobs["preview-deploy-smoke"].steps.find(
      ({ name }) => name === "Apply preview Kubernetes runtime secrets",
    );
    expect([env.UCP_BUSINESS_SIGNING_PRIVATE_JWK, env.UCP_BUSINESS_SIGNING_KEY_ID]).toEqual(["", ""]);
    const preview = parse(readFileSync("infrastructure/helm/platform/values.preview.yaml", "utf8"));
    const { nativeHost } = preview.components["platform-api"];
    expect(nativeHost.env[publicSigningKeysName]).toBe(publicSigningKeys(env));
  });
});
