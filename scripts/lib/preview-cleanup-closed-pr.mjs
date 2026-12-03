import { readFileSync } from "node:fs";

const sha = /^(?!0{40}$)[a-f0-9]{40}$/;

function timestamp(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value.replace(/Z$/, ".000Z")
  );
}

try {
  const [number, repository, base, expectedHead] = process.argv.slice(2);
  const pr = JSON.parse(readFileSync(0, "utf8"));
  if (
    !/^[1-9]\d*$/.test(number ?? "") ||
    !Number.isSafeInteger(Number(number)) ||
    !repository ||
    !base ||
    pr?.number !== Number(number) ||
    pr.base?.repo?.full_name !== repository ||
    pr.base.ref !== base ||
    pr.state !== "closed" ||
    !timestamp(pr.closed_at) ||
    !(pr.merged === true
      ? timestamp(pr.merged_at) && pr.merged_at <= pr.closed_at
      : pr.merged === false && pr.merged_at === null) ||
    typeof pr.head?.sha !== "string" ||
    !sha.test(pr.head.sha) ||
    (expectedHead && pr.head.sha !== expectedHead)
  ) {
    throw new Error();
  }
  console.log(pr.head.sha);
} catch {
  console.error("Exact closed pull request was not confirmed.");
  process.exitCode = 1;
}
