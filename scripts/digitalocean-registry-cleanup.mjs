#!/usr/bin/env node
// Deletes old release images from DigitalOcean's registry by digest. DigitalOcean's automatic garbage collection
// frees their layers later; nothing here makes the registry read-only, so a release can run at the same time.
import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeJsonRecord } from "./lib/output-file.mjs";

export const DIGITALOCEAN_REGISTRY_CLEANUP_VERSION = "digitalocean-registry-cleanup/v2";
const PLATFORM = "chase-sets-platform";
export const REPOSITORIES = [
  PLATFORM,
  "chase-sets-corten-admin",
  "chase-sets-corten-marketplace",
  "chase-sets-corten-public",
];

// How many of the newest releases stay in every repository. At 50 releases a day, 250 is about five days.
export const RELEASES_TO_KEEP = 250;
// Production must run one of this many newest releases, or nothing is deleted. The rest is room to roll back by hand.
export const PRODUCTION_WITHIN = RELEASES_TO_KEEP - 50;
export const PREVIEW_DAYS = 7;
// A push stores an image's parts before the index that names them, so young manifests stay.
export const MINIMUM_AGE_DAYS = 2;
// An hour allows 5,000 requests. A run's own limit can only lower this.
export const MAX_MANIFESTS_PER_RUN = 2000;
// How many it deletes before it lists everything again.
const ROUND = 250;

const DAY = 86_400_000;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
// A manifest with any other tag stays.
const KNOWN_TAG = /^(?:(?:tree-|pr-\d+-)?[0-9a-f]{40}|release-.+)$/;

/** Runs a command. The log is public, so a failure names the command and the HTTP status, not what it printed. */
export async function commandOutput(command, args) {
  try {
    const { stdout } = await promisify(execFile)(command, args, { maxBuffer: 2 ** 28, windowsHide: true });
    return stdout;
  } catch (error) {
    const status = /: (\d{3}) /.exec(error.stderr ?? "")?.[1] ?? error.code;
    throw new Error(`${[command, ...args.slice(0, 3)].join(" ")} failed (${status}).`);
  }
}

async function listManifests(output, repository) {
  const listed = new Map();
  // Twice, because a manifest tagged while the pages are read can be missed once. Its children would look unused.
  for (let read = 0; read < 2; read += 1) {
    const listing = await output("doctl", ["registry", "repository", "list-manifests", repository, "--output", "json"]);
    const manifests = JSON.parse(listing);
    if (!Array.isArray(manifests) || manifests.length === 0) throw new Error(`${repository} listed no manifests.`);
    for (const { digest, tags, blobs, updated_at } of manifests) {
      const updatedAt = Date.parse(updated_at);
      if (!DIGEST.test(digest) || !Number.isFinite(updatedAt)) {
        throw new Error(`${repository} listed a manifest without a digest or a date.`);
      }
      // The registry lists an untagged manifest it has just received with an empty tag.
      listed.set(digest, { repository, digest, tags: (tags ?? []).filter(Boolean), blobs: blobs ?? [], updatedAt });
    }
  }
  return listed;
}

async function readRegistry(output) {
  const marker = await output("git", ["ls-remote", "origin", "refs/heads/production"]);
  return {
    productionCommit: marker.split("\t")[0],
    listings: await Promise.all(REPOSITORIES.map((repository) => listManifests(output, repository))),
  };
}

/** An index with its children, parent first. A manifest that belongs to no index is a family of its own. */
function familiesOf(listing) {
  // An index lists its children, and itself, among its blobs.
  const childrenOf = ({ digest, blobs }) =>
    blobs.map((blob) => listing.get(blob.digest)).filter((child) => child && child.digest !== digest);
  const children = new Set([...listing.values()].flatMap(childrenOf));
  return [...listing.values()]
    .filter((manifest) => !children.has(manifest))
    .map((root) => {
      const family = new Set([root]);
      for (const member of family) for (const child of childrenOf(member)) family.add(child);
      return [...family];
    });
}

/**
 * Decides what stays and what this run deletes: first manifests with no tag, parent or child, then the oldest
 * families. Throws when it cannot be sure that what runs, or may be rolled back to, stays.
 */
export function planCleanup({ listings, productionCommit }, { now, limit = MAX_MANIFESTS_PER_RUN }) {
  const manifests = listings.flatMap((listing) => [...listing.values()]);
  // The newest date counts, so a release made from an older image that was tagged again is not taken for an old one.
  const taggedAt = new Map();
  for (const { tags, updatedAt } of manifests) {
    for (const tag of tags.filter((name) => COMMIT.test(name))) {
      taggedAt.set(tag, Math.max(updatedAt, taggedAt.get(tag) ?? 0));
    }
  }
  const releases = [...taggedAt.keys()].sort((a, b) => taggedAt.get(b) - taggedAt.get(a) || a.localeCompare(b));
  const productionPlace = releases.indexOf(productionCommit) + 1;
  if (productionPlace === 0 || productionPlace > PRODUCTION_WITHIN) {
    throw new Error(
      `Production's release is ${productionPlace ? `number ${productionPlace}` : "not"} among the images, newest first. ` +
        `Nothing is deleted unless it is one of the newest ${PRODUCTION_WITHIN}.`,
    );
  }

  const keptReleases = releases.slice(0, RELEASES_TO_KEEP);
  const keepsRelease = new Set(keptReleases);
  const stays = ({ tags, updatedAt }) =>
    now - updatedAt < MINIMUM_AGE_DAYS * DAY ||
    tags.some(
      (tag) =>
        keepsRelease.has(tag) ||
        !KNOWN_TAG.test(tag) ||
        (tag.startsWith("pr-") && now - updatedAt < PREVIEW_DAYS * DAY),
    );

  const kept = new Set();
  const deletable = [];
  for (const family of listings.flatMap(familiesOf)) {
    if (!family.some(stays)) {
      deletable.push(family);
      continue;
    }
    const [{ repository, digest, tags }] = family;
    const isIndex = tags.some((tag) => tag.startsWith("release-") || (COMMIT.test(tag) && repository !== PLATFORM));
    if (isIndex && family.length === 1) throw new Error(`${repository} lists no child of the kept index ${digest}.`);
    for (const member of family) kept.add(member.digest);
  }

  const alone = (family) => family.length === 1 && family[0].tags.length === 0;
  deletable.sort((a, b) => alone(b) - alone(a) || a[0].updatedAt - b[0].updatedAt);
  const selected = new Map();
  for (const family of deletable) {
    const added = family.filter(({ digest }) => !kept.has(digest) && !selected.has(digest));
    if (selected.size + added.length > limit) break;
    for (const member of added) selected.set(member.digest, member);
  }

  // A layer is freed when no remaining manifest in any repository uses it.
  const used = new Set(
    manifests.filter(({ digest }) => !selected.has(digest)).flatMap(({ blobs }) => blobs.map((blob) => blob.digest)),
  );
  const repositories = REPOSITORIES.map((repository, index) => {
    const own = [...listings[index].values()];
    const tags = new Set(own.flatMap((manifest) => manifest.tags));
    const oldest = keptReleases.findLast((commit) => tags.has(commit));
    const mine = [...selected.values()].filter((manifest) => manifest.repository === repository);
    let estimatedBytes = 0;
    for (const blob of mine.flatMap(({ blobs }) => blobs)) {
      if (used.has(blob.digest)) continue;
      used.add(blob.digest);
      estimatedBytes += blob.compressed_size_bytes ?? 0;
    }
    return {
      repository,
      kept: own.filter(({ digest }) => kept.has(digest)).length,
      deletable: own.filter(({ digest }) => !kept.has(digest)).length,
      deletableAlone: deletable.filter((family) => alone(family) && family[0].repository === repository).length,
      selected: mine.length,
      estimatedBytes,
      oldestKeptRelease: oldest ? { commit: oldest, taggedAt: new Date(taggedAt.get(oldest)).toISOString() } : null,
    };
  });
  return { releases: releases.length, productionPlace, repositories, kept, selected: [...selected.values()] };
}

const summaryOf = ({ repository, digest, tags, updatedAt }) => ({
  repository,
  digest,
  tags,
  updatedAt: new Date(updatedAt).toISOString(),
});

/** Plans, and unless it is a dry run deletes, giving `save` the record before the first deletion and as it goes. */
export async function cleanRegistry({ dryRun, limit = MAX_MANIFESTS_PER_RUN }, dependencies = {}) {
  const {
    output = commandOutput,
    env = process.env,
    now = Date.now(),
    save = async () => {},
    log = console.log,
  } = dependencies;
  const record = {
    schemaVersion: DIGITALOCEAN_REGISTRY_CLEANUP_VERSION,
    checkedAt: new Date(now).toISOString(),
    mode: dryRun ? "dry-run" : "apply",
    limit,
    result: "failure",
    errors: ["The cleanup did not finish."],
    repositories: [],
    selected: [],
    deleted: [],
  };
  try {
    if (!dryRun && env.GITHUB_ACTIONS !== "true") {
      throw new Error("Registry cleanup deletes only in GitHub Actions. Use --dry-run=true here.");
    }
    let plan = planCleanup(await readRegistry(output), { now, limit });
    const { releases, productionPlace, repositories, selected } = plan;
    Object.assign(record, { releases, productionPlace, repositories, selected: selected.map(summaryOf) });
    await save(record);
    let remaining = selected;
    while (!dryRun && remaining.length > 0) {
      // A failure ends the run, so an index that stays never loses its children.
      for (const manifest of remaining.slice(0, ROUND)) {
        const { repository, digest } = manifest;
        await output("doctl", ["registry", "repository", "delete-manifest", repository, digest, "--force"]);
        record.deleted.push(summaryOf(manifest));
      }
      await save(record);
      log(`Deleted ${record.deleted.length} of ${record.selected.length}.`);
      const registry = await readRegistry(output);
      for (const { digest } of record.deleted) for (const listing of registry.listings) listing.delete(digest);
      const lost = [...plan.kept].filter((digest) => !registry.listings.some((listing) => listing.has(digest)));
      if (lost.length > 0) throw new Error(`The registry no longer lists ${lost.length} manifest(s) that had to stay.`);
      // What gained a tag or a parent meanwhile now stays. Nothing is added to the first selection.
      plan = planCleanup(registry, { now, limit: Infinity });
      const deletable = new Set(plan.selected.map(({ digest }) => digest));
      remaining = selected.filter(({ digest }) => deletable.has(digest));
    }
    Object.assign(record, { result: "success", errors: [] });
  } catch (error) {
    record.errors = [error.message];
  }
  await save(record);
  return record;
}

export function summarize(record) {
  const rows = record.repositories.map(
    ({ repository, kept, deletable, deletableAlone, selected, estimatedBytes, oldestKeptRelease: oldest }) =>
      `| ${[repository, kept, deletable, deletableAlone, selected, (estimatedBytes / 1e9).toFixed(2), oldest ? `${oldest.commit.slice(0, 10)}, ${oldest.taggedAt}` : "none"].join(" | ")} |`,
  );
  return [
    "## DigitalOcean Registry Cleanup",
    "",
    `- Result: ${record.result}`,
    `- Mode: ${record.mode}`,
    `- Limit: ${record.limit} manifests`,
    `- Selected: ${record.selected.length}`,
    `- Deleted: ${record.deleted.length}`,
    ...(rows.length > 0
      ? [
          `- Production's release: number ${record.productionPlace} of ${record.releases}, newest first`,
          "",
          "| Repository | Kept | Can be deleted | With no tag, parent or child | Selected | Estimated GB freed | Oldest kept release |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          ...rows,
        ]
      : []),
    ...(record.errors.length > 0 ? ["", "### Errors", ...record.errors.map((error) => `- ${error}`)] : []),
    "",
  ].join("\n");
}

export function validateDigitalOceanRegistryCleanupRecord(record) {
  const isManifest = (entry) => REPOSITORIES.includes(entry?.repository) && DIGEST.test(entry.digest);
  const checks = {
    schemaVersion: (value) => value === DIGITALOCEAN_REGISTRY_CLEANUP_VERSION,
    checkedAt: (value) => Number.isFinite(Date.parse(value)),
    mode: (value) => ["apply", "dry-run"].includes(value),
    limit: (value) => Number.isInteger(value) && value > 0 && value <= MAX_MANIFESTS_PER_RUN,
    result: (value) => ["success", "failure"].includes(value),
    errors: (value) => Array.isArray(value) && (record.result === "success") === (value.length === 0),
    repositories: (value) =>
      Array.isArray(value) && (value.length === REPOSITORIES.length || record.errors?.length > 0),
    selected: (value) => Array.isArray(value) && value.every(isManifest),
    deleted: (value) =>
      Array.isArray(value) && value.every(isManifest) && (record.mode === "apply" || value.length === 0),
  };
  return Object.entries(checks)
    .filter(([field, isValid]) => !isValid(record?.[field]))
    .map(([field]) => `${field} is missing or invalid`);
}

export function parseArguments(argv) {
  const options = {};
  for (const argument of argv) {
    const [, name, value] = /^--(dry-run|limit|out)=(.*)$/.exec(argument) ?? [];
    if (!name || name in options) throw new Error(`Unknown or repeated argument: ${argument}`);
    options[name] = value;
  }
  if (!["true", "false"].includes(options["dry-run"])) throw new Error("--dry-run must be true or false.");
  const limit = options.limit ? Number(options.limit) : MAX_MANIFESTS_PER_RUN;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MANIFESTS_PER_RUN) {
    throw new Error(`--limit must be a whole number from 1 to ${MAX_MANIFESTS_PER_RUN}.`);
  }
  return { dryRun: options["dry-run"] === "true", limit, out: options.out };
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  const { out, ...options } = parseArguments(process.argv.slice(2));
  const record = await cleanRegistry(options, {
    save: async (current) => {
      if (out) await writeJsonRecord(out, current);
    },
  });
  const summary = summarize(record);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  process.exitCode = record.result === "success" ? 0 : 1;
}
