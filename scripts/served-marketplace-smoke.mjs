#!/usr/bin/env node
// Checks the marketplace that production serves to invited accounts before its public launch: the page answers and asks
// search engines to stay away, an uninvited registration is refused, and an invitation link still reaches its page.
// It records what each request answered, also when a check fails. It imports only Node built-ins because Platform
// Deploy extracts this one file from the workflow's commit; the release in the workspace can be older.
import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REFUSED = "registration_admission_required";

export async function smokeServedMarketplace(baseUrl, { timeoutMs = 30_000 } = {}) {
  const answers = { root: null, registration: null, malformedInvitation: null };
  const read = async (path, init) => {
    const response = await fetch(`${baseUrl}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      ...init,
    });
    return { status: response.status, body: await response.text() };
  };
  const check = async () => {
    const root = await read("/");
    const noindex = /<meta[^>]+name="robots"[^>]+content="noindex,nofollow"/i.test(root.body);
    answers.root = { status: root.status, noindex };
    if (root.status !== 200) return `Served marketplace root must return 200; got ${root.status}.`;
    if (!noindex) return "Served marketplace root must render noindex,nofollow metadata.";

    const registration = await read("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "served-marketplace-smoke-uninvited@invalid.example" }),
    });
    const code = errorCode(registration.body);
    answers.registration = { status: registration.status, code };
    if (registration.status !== 403 || code !== REFUSED) {
      return `Unauthenticated registration must return 403 ${REFUSED}; got ${registration.status} ${code ?? "missing-code"}.`;
    }

    const invitation = await read("/invite/ivt_malformed?token=malformed");
    answers.malformedInvitation = { status: invitation.status };
    if (invitation.status !== 200 && invitation.status !== 302) {
      return `Malformed invitation route must remain routed with 200 or 302; got ${invitation.status}.`;
    }
  };
  const failure = await check().catch(
    (error) => `Served marketplace did not answer: ${error.cause?.code ?? error.cause?.message ?? error.message}`,
  );
  return {
    schemaVersion: "served-marketplace-smoke/v1",
    checkedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    baseUrl,
    ...(failure ? { result: "failed", failure } : {}),
    ...answers,
  };
}

function errorCode(body) {
  try {
    const code = JSON.parse(body)?.error?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

async function main(baseUrl, evidencePath) {
  if (!baseUrl || !evidencePath) {
    console.error("Usage: served-marketplace-smoke.mjs <base URL> <evidence file>");
    return 1;
  }
  const evidence = await smokeServedMarketplace(baseUrl);
  const text = `${JSON.stringify(evidence, null, 2)}\n`;
  writeFileSync(evidencePath, text);
  process.stdout.write(text);
  if (!evidence.failure) return 0;
  console.error(evidence.failure);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await main(...process.argv.slice(2));
}
