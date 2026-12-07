import { readFileSync } from "node:fs";
import {
  DISCOVERY_PULL_REQUEST_TIMEOUT_MS,
  PREVIEW_CLEANUP_BATCH_SIZE,
  PREVIEW_CLEANUP_LOOKUP_WORKERS,
} from "../digitalocean-preview-cleanup-sweep.mjs";

const sha = /^(?!0{40}$)[a-f0-9]{40}$/;

function timestamp(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value.replace(/Z$/, ".000Z")
  );
}

function confirmedHead(pr, { number, repository, base, expectedHead }) {
  if (
    pr?.number !== number ||
    pr.base?.repo?.full_name !== repository ||
    typeof pr.base.ref !== "string" ||
    pr.base.ref.length === 0 ||
    (base !== undefined && pr.base.ref !== base) ||
    pr.state !== "closed" ||
    !timestamp(pr.closed_at) ||
    !(pr.merged === true
      ? timestamp(pr.merged_at) && pr.merged_at <= pr.closed_at
      : pr.merged === false && pr.merged_at === null) ||
    typeof pr.head?.sha !== "string" ||
    !sha.test(pr.head.sha) ||
    (expectedHead && pr.head.sha !== expectedHead)
  ) {
    return null;
  }
  return pr.head.sha;
}

async function printDailyTargets(batch, repository) {
  const githubToken = process.env.GH_TOKEN;
  const targets = Array.isArray(batch?.targets) ? batch.targets.map((target) => target?.prNumber) : [];
  if (
    !githubToken ||
    targets.length === 0 ||
    targets.length > PREVIEW_CLEANUP_BATCH_SIZE ||
    targets.some((number) => !Number.isSafeInteger(number) || number <= 0) ||
    new Set(targets).size !== targets.length
  ) {
    throw new Error("Invalid scheduled cleanup batch.");
  }

  for (let offset = 0; offset < targets.length; offset += PREVIEW_CLEANUP_LOOKUP_WORKERS) {
    const admitted = await Promise.all(
      targets.slice(offset, offset + PREVIEW_CLEANUP_LOOKUP_WORKERS).map(async (number) => {
        try {
          const response = await fetch(`https://api.github.com/repos/${repository}/pulls/${number}`, {
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${githubToken}`,
              "X-GitHub-Api-Version": "2022-11-28",
            },
            redirect: "error",
            signal: AbortSignal.timeout(DISCOVERY_PULL_REQUEST_TIMEOUT_MS),
          });
          if (response.ok && confirmedHead(await response.json(), { number, repository })) return number;
        } catch {
          // Treat lookup failure like incomplete closure evidence, never like permission to delete.
        }
        console.error(`Skipping scheduled cleanup for PR ${number}: current closure not confirmed.`);
        return null;
      }),
    );
    for (const number of admitted) if (number !== null) console.log(number);
  }
}

try {
  const [number, repository, base, expectedHead] = process.argv.slice(2);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Invalid repository.");
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (number === "--daily") {
    await printDailyTargets(input, repository);
  } else {
    if (!/^[1-9]\d*$/.test(number ?? "") || !Number.isSafeInteger(Number(number)) || !base) throw new Error();
    const head = confirmedHead(input, { number: Number(number), repository, base, expectedHead });
    if (!head) throw new Error();
    console.log(head);
  }
} catch {
  console.error("Exact closed pull request was not confirmed.");
  process.exitCode = 1;
}
