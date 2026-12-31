import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyPasskeyAuthentication } from "./webauthn";

const ORIGIN = "https://app.test";
const CHALLENGE = Buffer.from("challenge_value").toString("base64url");
const CREDENTIAL_ID = Buffer.from("external_credential").toString("base64url");
const PRESENT = 0x01;
const VERIFIED = 0x04;

/** The native API host checks passkeys as this version does (`auth-api/src/webauthn.rs` and `webauthn_new.rs`). */
it("checks passkeys with the version of the library that the native host follows", () => {
  const library = new URL("../../node_modules/@simplewebauthn/server/package.json", import.meta.url);
  expect(JSON.parse(readFileSync(library, "utf8"))).toMatchObject({ version: "13.3.2" });
});

const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });

/** The stored form of the public key: a COSE EC2 key for ES256. */
function storedPublicKey() {
  const { x, y } = keys.publicKey.export({ format: "jwk" });
  return Buffer.concat([
    Buffer.from("a5010203262001215820", "hex"),
    Buffer.from(x ?? "", "base64url"),
    Buffer.from("225820", "hex"),
    Buffer.from(y ?? "", "base64url"),
  ]).toString("base64url");
}

/** What a browser sends after an authenticator signed, with a real signature. */
function assertion(flags: number, clientData: Readonly<Record<string, unknown>> = {}, counter = 8) {
  const count = Buffer.alloc(4);
  count.writeUInt32BE(counter);
  const authenticatorData = Buffer.concat([
    createHash("sha256").update("app.test").digest(),
    Buffer.from([flags]),
    count,
  ]);
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: "webauthn.get", challenge: CHALLENGE, origin: ORIGIN, ...clientData }),
  );
  const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
  return {
    id: CREDENTIAL_ID,
    rawId: CREDENTIAL_ID,
    type: "public-key",
    response: {
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authenticatorData.toString("base64url"),
      signature: sign("sha256", signed, keys.privateKey).toString("base64url"),
    },
    clientExtensionResults: {},
  };
}

function verify(webauthnResponse: unknown) {
  return verifyPasskeyAuthentication(new Request(`${ORIGIN}/passkeys/sign-in`, { headers: { origin: ORIGIN } }), {
    webauthnResponse,
    expectedChallenge: CHALLENGE,
    externalCredentialId: CREDENTIAL_ID,
    publicKey: storedPublicKey(),
    signCount: 7,
  });
}

describe("verifying a passkey sign-in", () => {
  it.each([{}, { crossOrigin: false }])("accepts a person who was present and verified (%o)", async (clientData) => {
    await expect(verify(assertion(PRESENT | VERIFIED, clientData))).resolves.toMatchObject({
      externalCredentialId: CREDENTIAL_ID,
      newSignCount: 8,
    });
  });

  it.each([
    ["nobody was present", assertion(VERIFIED)],
    ["the person was not verified", assertion(PRESENT)],
    ["the page was inside another site's frame", assertion(PRESENT | VERIFIED, { crossOrigin: true })],
    ["the browser names another top page", assertion(PRESENT | VERIFIED, { topOrigin: "https://other.test" })],
    ["the counter did not move", assertion(PRESENT | VERIFIED, {}, 7)],
  ])("refuses when %s", async (_name, response) => {
    await expect(verify(response)).resolves.toBeNull();
  });
});
