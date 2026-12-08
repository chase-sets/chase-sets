import { readFileSync } from "node:fs";
import { decideIdleDraftNamespace } from "../digitalocean-preview-cleanup-sweep.mjs";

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

function isIdleDraft(pr, namespace, number, repository) {
  const metadata = namespace?.metadata;
  return (
    pr?.number === number &&
    pr.base?.repo?.full_name === repository &&
    pr.state === "open" &&
    pr.draft === true &&
    metadata?.name === `chase-sets-pr-${number}` &&
    metadata.deletionTimestamp == null &&
    timestamp(metadata.creationTimestamp) &&
    decideIdleDraftNamespace(metadata, pr, Date.now()).decision === "idle-draft"
  );
}

try {
  const [number, repository, base, expectedHead] = process.argv.slice(2);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Invalid repository.");
  if (!/^[1-9]\d*$/.test(number ?? "") || !Number.isSafeInteger(Number(number))) throw new Error();
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (base === "--idle-draft") {
    if (!isIdleDraft(input, JSON.parse(readFileSync(expectedHead, "utf8")), Number(number), repository))
      throw new Error();
  } else {
    const head = confirmedHead(input, { number: Number(number), repository, base, expectedHead });
    if (!head) throw new Error();
    console.log(head);
  }
} catch {
  console.error("Current pull request or preview namespace did not meet cleanup eligibility.");
  process.exitCode = 1;
}
