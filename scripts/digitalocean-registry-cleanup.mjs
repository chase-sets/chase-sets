#!/usr/bin/env node
// Deletes old release images from DigitalOcean's registry by digest. DigitalOcean's automatic garbage collection
// frees their layers later; nothing here makes the registry read-only, so a release can run at the same time.
import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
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
// For pull requests that are closed. Images of open ones stay.
export const PREVIEW_DAYS = 7;
export const MINIMUM_AGE_DAYS = 2;
// The token allows 5,000 requests an hour, and listing the largest repository takes about 70.
export const MAX_MANIFESTS_PER_RUN = 1500;
// How many it deletes from one listing, and for how long it trusts that listing.
export const CHUNK = 50;
const CHUNK_MS = 120_000;
// A push while the pages are read can spoil a listing. So can the registry's order, which is not stable for manifests
// of the same second: one appears on two pages and another on none. Pages of another size then divide them elsewhere.
const LISTING_ATTEMPTS = 6;
const pageSize = (attempt) => 207 - 7 * attempt;

const DAY = 86_400_000;
const WORKFLOW = "/.github/workflows/platform-registry-cleanup.yml@refs/heads/main";
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PREVIEW = /^pr-(\d+)-[0-9a-f]{40}$/;
// A manifest with any other tag stays.
const isKnownTag = (tag) => /^(?:tree-)?[0-9a-f]{40}$|^release-./.test(tag) || PREVIEW.test(tag);
const keyOf = ({ repository, digest }) => `${repository}@${digest}`;

/** Runs a command. The log is public, so a failure names the command and the HTTP status, not what it printed. */
export async function commandOutput(command, args) {
  try {
    const options = { maxBuffer: 2 ** 28, timeout: 120_000, windowsHide: true };
    return (await promisify(execFile)(command, args, options)).stdout;
  } catch (error) {
    const status = /: (\d{3}) /.exec(error.stderr ?? "")?.[1] ?? error.code ?? error.signal;
    throw new Error(`${[command, ...args.slice(0, 3)].join(" ")} failed (${status}).`);
  }
}

/** Reads the registry's API. `doctl` cannot set the page size. */
export async function readRegistry(path) {
  const response = await fetch(`https://api.digitalocean.com/v2/registry${path}`, {
    headers: { authorization: `Bearer ${process.env.DIGITALOCEAN_ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`The registry's API answered ${response.status}.`);
  return response.json();
}

/** How many manifests an image's own index must name. Fewer means that the listing left some out. */
function fewestChildren({ repository, tags }) {
  if (tags.some((tag) => PREVIEW.test(tag) || (COMMIT.test(tag) && repository !== PLATFORM))) return 2;
  return tags.some((tag) => tag.startsWith("release-")) ? 1 : 0;
}

/** One repository's manifests with their parents and children. Throws unless the listing is whole. */
async function readListing(read, repository, size) {
  const refuse = (problem) => {
    throw new Error(`The listing of ${repository} ${problem}.`);
  };
  const { registry } = await read("");
  const rows = [];
  let expected;
  for (let page = 1, last; !last; page += 1) {
    const path = `/${registry.name}/repositories/${repository}/digests?per_page=${size}&page=${page}`;
    const { manifests, meta } = await read(path);
    rows.push(...manifests);
    expected = meta.total;
    last = manifests.length === 0 || rows.length >= expected;
  }
  if (rows.length === 0) refuse("is empty");
  const listing = new Map();
  for (const { digest, tags, blobs, updated_at } of rows) {
    const updatedAt = Date.parse(updated_at);
    // Every manifest names itself among its blobs, and at least one layer or image.
    const isWhole =
      Number.isFinite(updatedAt) &&
      Array.isArray(blobs) &&
      blobs.length > 1 &&
      blobs.every((blob) => DIGEST.test(blob?.digest)) &&
      blobs.some((blob) => blob.digest === digest);
    if (!isWhole) refuse("has a manifest without its digest, date or blobs");
    if (listing.has(digest)) refuse("names a manifest twice");
    // An untagged manifest has no tags in the listing, or an empty one just after its push.
    const named = (tags ?? []).filter(Boolean).sort();
    listing.set(digest, { repository, digest, tags: named, blobs, updatedAt, parents: [], children: [] });
  }
  if (listing.size !== expected) refuse(`has ${listing.size} manifests where the registry counts ${expected}`);
  for (const manifest of listing.values()) {
    const others = manifest.blobs.filter(({ digest }) => digest !== manifest.digest);
    manifest.children = others.map(({ digest }) => listing.get(digest)).filter(Boolean);
    // An index names manifests and an image names layers, never both.
    const isMixed = manifest.children.length > 0 && manifest.children.length < others.length;
    if (isMixed || manifest.children.length < fewestChildren(manifest)) refuse("has an index without all its images");
    for (const child of manifest.children) child.parents.push(manifest);
  }
  return listing;
}

async function listManifests({ read, sleep }, repository) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readListing(read, repository, pageSize(attempt));
    } catch (error) {
      if (attempt === LISTING_ATTEMPTS) throw error;
      // Long enough, over all attempts, for the limit of 250 requests a minute.
      await sleep(15_000);
    }
  }
}

async function readOpenPullRequests(output) {
  const path = "repos/{owner}/{repo}/pulls?state=open&per_page=100";
  const numbers = (await output("gh", ["api", "--paginate", path, "--jq", ".[].number"])).split(/\s+/).filter(Boolean);
  if (numbers.length === 0 || !numbers.every((number) => /^\d+$/.test(number))) {
    throw new Error("GitHub did not list the open pull requests.");
  }
  return new Set(numbers);
}

/** Manifests that are connected, parents before their children. They stay or go together. */
function groupsOf(listing) {
  const seen = new Set();
  const visit = (manifest, into, next) => {
    if (into.has(manifest)) return;
    into.add(manifest);
    for (const other of next(manifest)) visit(other, into, next);
  };
  return [...listing.values()].flatMap((manifest) => {
    if (seen.has(manifest)) return [];
    const group = new Set();
    visit(manifest, group, ({ parents, children }) => [...parents, ...children]);
    const ordered = [];
    const place = (member) => {
      if (seen.has(member)) return;
      seen.add(member);
      member.children.forEach(place);
      ordered.unshift(member);
    };
    group.forEach(place);
    return [ordered];
  });
}

/**
 * Decides what stays and what this run deletes: first manifests with no tag, parent or child, then the oldest
 * groups. Throws when it cannot be sure that what production runs stays.
 */
export function planCleanup({ listings, productionCommit, openPullRequests }, { now, limit = MAX_MANIFESTS_PER_RUN }) {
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
  const hasTag = (listing, tag) => [...listing.values()].some(({ tags }) => tags.includes(tag));
  const without = REPOSITORIES.filter((_, index) => !hasTag(listings[index], productionCommit));
  if (without.length > 0) throw new Error(`Production's release has no image in ${without.join(", ")}.`);

  const keptReleases = releases.slice(0, RELEASES_TO_KEEP);
  const keepsRelease = new Set(keptReleases);
  // A push stores an image's parts before the index that names them. Whatever is as young as a kept release stays,
  // even if the listing does not show what it belongs to.
  const youngest = Math.min(now - MINIMUM_AGE_DAYS * DAY, taggedAt.get(keptReleases.at(-1)) - DAY);
  const keepsTag = (tag, updatedAt) => {
    const pullRequest = PREVIEW.exec(tag)?.[1];
    if (pullRequest) return openPullRequests.has(pullRequest) || now - updatedAt < PREVIEW_DAYS * DAY;
    return keepsRelease.has(tag) || !isKnownTag(tag);
  };
  const stays = ({ tags, updatedAt }) => updatedAt > youngest || tags.some((tag) => keepsTag(tag, updatedAt));

  const groups = listings.flatMap(groupsOf);
  const kept = new Set(groups.filter((group) => group.some(stays)).flat());
  const isAlone = (group) => group.length === 1 && group[0].tags.length === 0;
  const deletable = groups
    .filter(([first]) => !kept.has(first))
    .map((group) => ({ group, alone: isAlone(group), age: Math.min(...group.map(({ updatedAt }) => updatedAt)) }))
    .sort((a, b) => b.alone - a.alone || a.age - b.age);
  const selected = [];
  for (const { group } of deletable) {
    if (selected.length + group.length > limit) break;
    selected.push(...group);
  }

  // A layer is freed when no remaining manifest in any repository uses it.
  const goes = new Set(selected);
  const used = new Set(
    manifests.filter((manifest) => !goes.has(manifest)).flatMap(({ blobs }) => blobs.map(({ digest }) => digest)),
  );
  const repositories = REPOSITORIES.map((repository, index) => {
    const isOwn = (manifest) => manifest.repository === repository;
    const oldest = keptReleases.findLast((commit) => hasTag(listings[index], commit));
    const mine = selected.filter(isOwn);
    let estimatedBytes = 0;
    for (const blob of mine.flatMap(({ blobs }) => blobs)) {
      if (used.has(blob.digest)) continue;
      used.add(blob.digest);
      estimatedBytes += blob.compressed_size_bytes ?? 0;
    }
    return {
      repository,
      kept: [...kept].filter(isOwn).length,
      deletable: deletable.flatMap(({ group }) => group).filter(isOwn).length,
      deletableAlone: deletable.filter(({ group, alone }) => alone && isOwn(group[0])).length,
      selected: mine.length,
      estimatedBytes,
      oldestKeptRelease: oldest ? { commit: oldest, taggedAt: new Date(taggedAt.get(oldest)).toISOString() } : null,
    };
  });
  return { releases: releases.length, productionPlace, repositories, kept: [...kept], selected };
}

const summaryOf = ({ repository, digest, tags, updatedAt }) => ({
  repository,
  digest,
  tags,
  updatedAt: new Date(updatedAt).toISOString(),
});

/** Deletes what the plan selected from one repository, in chunks, each from a listing made just before it. */
async function deleteFrom(repository, { plan, tools, record, save }) {
  const isOwn = (manifest) => manifest.repository === repository;
  const remaining = plan.selected.filter(isOwn);
  while (remaining.length > 0) {
    const live = await listKept();
    const until = tools.clock() + CHUNK_MS;
    const gone = new Set();
    while (remaining.length > 0 && gone.size < CHUNK && tools.clock() < until) {
      const planned = remaining.shift();
      const current = live.get(planned.digest);
      const isUnchanged =
        current?.updatedAt === planned.updatedAt &&
        current.tags.join() === planned.tags.join() &&
        current.parents.every((parent) => gone.has(parent));
      if (!isUnchanged) {
        record.skipped.push(summaryOf(planned));
        continue;
      }
      // A failure ends the run, so an index that stays never loses its images.
      await tools.output("doctl", ["registry", "repository", "delete-manifest", repository, planned.digest, "--force"]);
      gone.add(current);
      record.deleted.push(summaryOf(planned));
    }
    await save(record);
    tools.log(`Deleted ${record.deleted.length} of ${record.selected.length}.`);
    if (remaining.length === 0) await listKept();
  }

  async function listKept() {
    const live = await listManifests(tools, repository);
    const lost = plan.kept.filter((manifest) => isOwn(manifest) && !live.has(manifest.digest));
    if (lost.length > 0) throw new Error(`${repository} no longer lists ${lost.length} manifest(s) that had to stay.`);
    return live;
  }
}

/** Plans, and in the mode "apply" deletes. `save` gets the record before the first deletion and as it goes. */
export async function cleanRegistry({ mode, limit }, dependencies = {}) {
  checkOptions({ mode, limit });
  const { env = process.env, save = async () => {} } = dependencies;
  const tools = {
    output: commandOutput,
    read: readRegistry,
    clock: Date.now,
    sleep: delay,
    log: console.log,
    ...dependencies,
  };
  const now = tools.clock();
  const record = {
    schemaVersion: DIGITALOCEAN_REGISTRY_CLEANUP_VERSION,
    checkedAt: new Date(now).toISOString(),
    mode,
    limit,
    result: "failure",
    errors: ["The cleanup did not finish."],
    repositories: [],
    selected: [],
    deleted: [],
    skipped: [],
  };
  try {
    // This stops a mistake, such as a run from a checkout. It is no protection against someone who sets the variable.
    if (mode === "apply" && !env.GITHUB_WORKFLOW_REF?.endsWith(WORKFLOW)) {
      throw new Error("Registry cleanup deletes only in its GitHub workflow on main. Use --dry-run=true here.");
    }
    const marker = await tools.output("git", ["ls-remote", "origin", "refs/heads/production"]);
    const openPullRequests = await readOpenPullRequests(tools.output);
    const listings = await Promise.all(REPOSITORIES.map((repository) => listManifests(tools, repository)));
    const plan = planCleanup({ listings, productionCommit: marker.split("\t")[0], openPullRequests }, { now, limit });
    const { releases, productionPlace, repositories, selected } = plan;
    Object.assign(record, { releases, productionPlace, repositories, selected: selected.map(summaryOf) });
    await save(record);
    if (mode === "apply") {
      for (const repository of REPOSITORIES) await deleteFrom(repository, { plan, tools, record, save });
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
    `- Left because they changed meanwhile: ${record.skipped.length}`,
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

const isMode = (value) => ["apply", "dry-run"].includes(value);
const isLimit = (value) => Number.isInteger(value) && value > 0 && value <= MAX_MANIFESTS_PER_RUN;

function checkOptions({ mode, limit }) {
  if (!isMode(mode)) throw new Error("The mode must be apply or dry-run.");
  if (!isLimit(limit)) throw new Error(`The limit must be a whole number from 1 to ${MAX_MANIFESTS_PER_RUN}.`);
}

export function validateDigitalOceanRegistryCleanupRecord(record) {
  const isManifest = (entry) => REPOSITORIES.includes(entry?.repository) && DIGEST.test(entry.digest);
  const areManifests = (value) => Array.isArray(value) && value.every(isManifest);
  const checks = {
    schemaVersion: (value) => value === DIGITALOCEAN_REGISTRY_CLEANUP_VERSION,
    checkedAt: (value) => Number.isFinite(Date.parse(value)),
    mode: isMode,
    limit: isLimit,
    result: (value) => ["success", "failure"].includes(value),
    errors: (value) => Array.isArray(value) && (record.result === "success") === (value.length === 0),
    repositories: (value) =>
      Array.isArray(value) && (value.length === REPOSITORIES.length || record.errors?.length > 0),
    selected: areManifests,
    deleted: (value) => areManifests(value) && (record.mode === "apply" || value.length === 0),
    skipped: areManifests,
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
  const parsed = {
    mode: { true: "dry-run", false: "apply" }[options["dry-run"]],
    limit: options.limit ? Number(options.limit) : MAX_MANIFESTS_PER_RUN,
  };
  checkOptions(parsed);
  return { ...parsed, out: options.out };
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
