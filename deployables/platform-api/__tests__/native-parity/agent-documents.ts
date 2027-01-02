import { generateKeyPairSync } from "node:crypto";
import type { Bench } from "./bench";
import { publicHost, publicSigningKeys, withoutSigningKeys } from "./hosts";

const profile = "/.well-known/ucp";
const documents = [profile, "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"];
const forwarding = "CHASE_SETS_TRUST_FORWARDED_HEADERS";
const signingKeys = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";

type Headers = Readonly<Record<string, string>>;

/** Hosts a caller may name itself. */
const hosts = [publicHost, "API.Test", `${publicHost}:6182`, "localhost", "127.0.0.1:80", "[::1]:80"];
/** What a proxy says of a caller, and what a caller may only pretend. */
const forwarded: readonly Headers[] = [
  { "x-forwarded-host": "shop.example", "x-forwarded-proto": "https" },
  { "x-forwarded-host": " Shop.Example:8443 , other.example", "x-forwarded-proto": "HTTPS, http" },
  { "x-forwarded-host": "shop.example", "x-forwarded-proto": "http" },
  { "x-forwarded-host": "shop.example" },
  { "x-forwarded-host": "shop.localhost", "x-forwarded-proto": "http" },
  { "x-forwarded-host": "[::1]:80" },
  { "x-forwarded-proto": "https" },
  { "x-forwarded-proto": "ftp" },
  { "x-forwarded-host": "", "x-forwarded-proto": "" },
  { "x-forwarded-host": " ,shop.example", "x-forwarded-proto": " ,https" },
];
/** No host is called so. The TypeScript API says it back, and the native host leaves that to it. */
const unheardOf: readonly Headers[] = [
  { "x-forwarded-host": 'shop.example/"path"' },
  { "x-forwarded-host": "caller@shop.example" },
  { "x-forwarded-host": "[::1" },
];

export async function answered({ compare, fixture }: Bench) {
  for (const path of documents) {
    for (const [name, { headers }] of Object.entries(fixture.callers))
      await compare.same(`${path} for ${name}`, 200, { path, headers });
    await compare.same(`HEAD ${path}`, 200, { path, method: "HEAD" });
    await compare.same(`${path} with a query`, 200, { path: `${path}?a=1&a=%zz` });
    for (const host of hosts) await compare.same(`${path} at ${host}`, 200, { path, headers: { host } });
  }
  const { native } = await compare.ask({ path: profile });
  const { keys } = native.json<{ keys: unknown }>();
  const is = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
  compare.note(
    "the keys of the profile",
    is(keys, publicSigningKeys) ? null : "are not the public ones, in their order",
  );
}

/** A business that signs with no key, as every environment's does so far. Its profile says nothing of keys. */
export async function unsigned({ compare, restart }: Bench) {
  await restart({ [signingKeys]: "[]" });
  await withoutSigningKeys(async () => {
    for (const path of documents) await compare.same(`${path} of a business without keys`, 200, { path });
    const { native } = await compare.ask({ path: profile });
    compare.note("the keys of a business without any", "keys" in native.json<object>() ? "are told" : null);
  });
  await restart();
  await compare.same("the profile once there are keys", 200, { path: profile });
}

export async function behindProxies({ compare, restart }: Bench) {
  const all = [...forwarded, ...unheardOf];
  const told = Object.fromEntries(all.map((headers) => [JSON.stringify(headers), headers]));
  const before = process.env[forwarding];
  try {
    for (const setting of [undefined, "false", "1", " True "]) {
      if (setting === undefined) delete process.env[forwarding];
      else process.env[forwarding] = setting;
      await restart(setting === undefined ? {} : { [forwarding]: setting });
      const isTrusted = setting === " True ";
      for (const path of documents)
        for (const [name, headers] of Object.entries(told))
          await compare.same(
            `${path} with ${name}, trusted: ${setting}`,
            200,
            { path, headers },
            { relayed: isTrusted && unheardOf.includes(headers) },
          );
    }
  } finally {
    if (before === undefined) delete process.env[forwarding];
    else process.env[forwarding] = before;
    await restart();
  }
}

export async function relayed({ compare, restart }: Bench) {
  const relay = { relayed: true };
  for (const path of documents) {
    await compare.same(`${path} with a slash at its end`, 404, { path: `${path}/` }, relay);
    await compare.same(`a change of ${path}`, 404, { path, method: "POST", body: {} }, relay);
  }
  for (const path of ["/.well-known", "/.well-known/", "/.well-known/nothing", `${profile}/more`])
    await compare.same(path, 404, { path }, relay);
  // A host that was not told the keys leaves their profile to the TypeScript API, and only that.
  await restart({ [signingKeys]: " " });
  for (const path of documents)
    await compare.same(`${path} without keys`, 200, { path }, { relayed: path === profile });
  await restart();
}

/** A host never starts with a private key, nor tells what it was given. */
export async function privateKeys({ compare, hosts: { start } }: Bench) {
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  const given = [...publicSigningKeys, { ...key, kid: "merchant-next" }];
  const refused = await start({ [signingKeys]: JSON.stringify(given) }).then(
    async (host) => {
      await host.stop("SIGKILL");
      return null;
    },
    (error: unknown) => String(error),
  );
  compare.note("a host with a private key", refused === null ? "started" : null);
  if (refused === null) return;
  compare.note("why it did not start", refused.includes(signingKeys) ? null : "does not name the setting");
  const isTold = [key.d!, key.x!, "merchant-next"].some((text) => refused.includes(text));
  compare.note("what it says", isTold ? "holds a part of the key" : null);
}
