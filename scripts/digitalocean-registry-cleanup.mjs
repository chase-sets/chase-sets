#!/usr/bin/env node
// Deletes old release images from DigitalOcean's registry by digest. DigitalOcean's automatic garbage collection
// frees their layers later; nothing here makes the registry read-only, so a release can run at the same time.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeJsonRecord } from "./lib/output-file.mjs";

export const DIGITALOCEAN_REGISTRY_CLEANUP_VERSION = "digitalocean-registry-cleanup/v2";
const REGISTRY = "chase-sets";
export const REPOSITORIES = [
  "chase-sets-platform",
  "chase-sets-corten-admin",
  "chase-sets-corten-marketplace",
  "chase-sets-corten-public",
];

// How many of the newest releases stay in every repository. At 50 releases a day, 250 is about five days.
export const RELEASES_TO_KEEP = 250;
// Production must run one of this many newest releases, or nothing is deleted. The rest is room to roll back by hand.
export const PRODUCTION_WITHIN = RELEASES_TO_KEEP - 50;
// Nothing younger is deleted. That covers what staging, production and recent previews run.
export const MINIMUM_AGE_DAYS = 14;
// The token allows 5,000 requests an hour, and listing the largest repository takes about 70.
export const MAX_MANIFESTS_PER_RUN = 1500;
// How many it deletes from one listing, and for how long it trusts that listing.
export const CHUNK = 50;
const CHUNK_MS = 120_000;
// A push while the pages are read can spoil a listing. So can the registry's order, which is not stable for manifests
// of the same second: one appears on two pages and another on none. Pages of another size then divide them elsewhere.
const ATTEMPTS = 6;
const pageSize = (attempt) => 207 - 7 * attempt;
// How many manifests it reads from the registry at once.
const READS_AT_ONCE = 20;

const DAY = 86_400_000;
const WORKFLOW = "chase-sets/chase-sets/.github/workflows/platform-registry-cleanup.yml@refs/heads/main";
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const INDEX_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];
const IMAGE_TYPES = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];
// A manifest with any other tag stays.
const KNOWN_TAG = /^(?:(?:tree-|pr-\d+-)?[0-9a-f]{40}|release-.+)$/;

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

async function request(name, url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${name} answered ${response.status}.`);
  return response;
}

/** Reads the registry's API. `doctl` cannot set the page size. */
export async function readRegistry(path) {
  const authorization = `Bearer ${process.env.DIGITALOCEAN_ACCESS_TOKEN}`;
  const response = await request("The registry's API", `https://api.digitalocean.com/v2/registry${path}`, {
    authorization,
  });
  return response.json();
}

/** Reads manifests as they were pushed, from the registry itself. This does not count towards the API's limit. */
export async function readManifests(repository, digests) {
  const token = process.env.DIGITALOCEAN_ACCESS_TOKEN;
  const scope = `service=registry.digitalocean.com&scope=repository:${REGISTRY}/${repository}:pull`;
  const login = await request("The registry's login", `https://api.digitalocean.com/v2/registry/auth?${scope}`, {
    authorization: `Basic ${Buffer.from(`${token}:${token}`).toString("base64")}`,
  });
  const headers = {
    authorization: `Bearer ${(await login.json()).token}`,
    accept: [...INDEX_TYPES, ...IMAGE_TYPES].join(", "),
  };
  const url = `https://registry.digitalocean.com/v2/${REGISTRY}/${repository}/manifests`;
  return Promise.all(
    digests.map(async (digest) => (await request("The registry", `${url}/${digest}`, headers)).text()),
  );
}

/** Tries again after a pause that is long enough, over all attempts, for the limit of 250 requests a minute. */
async function retry(sleep, action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action(attempt);
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
      await sleep(15_000);
    }
  }
}

const isText = (pattern, value) => typeof value === "string" && pattern.test(value);

/** One repository's manifests with their parents and children. Throws unless the listing is whole. */
async function readListing({ read, clock }, repository, size) {
  const refuse = (problem) => {
    throw new Error(`The listing of ${repository} ${problem}.`);
  };
  const rows = [];
  let total;
  for (let page = 1, last; !last; page += 1) {
    const path = `/${REGISTRY}/repositories/${repository}/digests?per_page=${size}&page=${page}`;
    const { manifests, meta } = await read(path);
    if (!Number.isInteger(meta?.total)) refuse("has a page without the registry's count");
    total ??= meta.total;
    if (meta.total !== total) refuse("changed while it was read");
    rows.push(...manifests);
    last = manifests.length === 0 || rows.length >= total;
  }
  if (rows.length === 0) refuse("is empty");
  const listing = new Map();
  for (const { digest, tags, blobs, updated_at } of rows) {
    const updatedAt = Date.parse(updated_at);
    if (!isText(DIGEST, digest) || !Array.isArray(blobs)) refuse("has a manifest without its digest or blobs");
    const isPast = isText(DATE, updated_at) && updatedAt > 0 && updatedAt <= clock();
    // JavaScript reads February 31 as March 3.
    if (!isPast || !updated_at.startsWith(new Date(updatedAt).toISOString().slice(0, 19)))
      refuse("has a manifest without a real date");
    if (listing.has(digest)) refuse("names a manifest twice");
    // An untagged manifest has no tags in the listing, or an empty one just after its push.
    const named = (tags ?? []).filter(Boolean).sort();
    listing.set(digest, { repository, digest, tags: named, blobs, updatedAt, parents: [], children: [] });
  }
  if (listing.size !== total) refuse(`has ${listing.size} manifests where the registry counts ${total}`);
  for (const manifest of listing.values()) {
    const others = manifest.blobs.filter(({ digest }) => digest !== manifest.digest);
    manifest.children = others.map(({ digest }) => listing.get(digest)).filter(Boolean);
    for (const child of manifest.children) child.parents.push(manifest);
  }
  return listing;
}

const listManifests = (tools, repository) =>
  retry(tools.sleep, (attempt) => readListing(tools, repository, pageSize(attempt)));

/** Manifests that are connected, parents before their children. They stay or go together. */
function groupsOf(listing) {
  const seen = new Set();
  return [...listing.values()].flatMap((manifest) => {
    if (seen.has(manifest)) return [];
    const group = new Set();
    const visit = (member) => {
      if (group.has(member)) return;
      group.add(member);
      [...member.parents, ...member.children].forEach(visit);
    };
    visit(manifest);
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

/** The images that a manifest names when it is an index. Throws unless the text is that manifest, and a known kind. */
function imagesNamedIn(text, digest) {
  const isPushed = `sha256:${createHash("sha256").update(text).digest("hex")}` === digest;
  const { mediaType, config, manifests } = isPushed ? JSON.parse(text) : {};
  const namesImages = manifests?.length > 0 && manifests.every((image) => IMAGE_TYPES.includes(image.mediaType));
  const isIndex = INDEX_TYPES.includes(mediaType) && namesImages && !config;
  const isImage = IMAGE_TYPES.includes(mediaType) && config && !manifests;
  if (!isIndex && !isImage) throw new Error(`The registry's answer for ${digest} is no image and no index of images.`);
  return (manifests ?? []).map((image) => image.digest);
}

/**
 * Reads every manifest that stays from the registry itself and connects each index with the images it names, because
 * the listing can leave one out. That can make another index stay, which is then read as well.
 */
async function connectKeptImages(listing, stays, { readManifests: read, sleep }) {
  const done = new Set();
  const indexes = new Set();
  const nextToRead = () => {
    const kept = groupsOf(listing).filter((group) => group.some(stays));
    return kept.flat().filter((manifest) => !done.has(manifest));
  };
  for (let next = nextToRead(); next.length > 0; next = nextToRead()) {
    for (let start = 0; start < next.length; start += READS_AT_ONCE) {
      const batch = next.slice(start, start + READS_AT_ONCE);
      const digests = batch.map(({ digest }) => digest);
      const named = await retry(sleep, async () => {
        const texts = await read(batch[0].repository, digests);
        return digests.map((digest, index) => imagesNamedIn(texts[index], digest));
      });
      batch.forEach((parent, index) => {
        done.add(parent);
        for (const digest of named[index]) {
          const child = listing.get(digest);
          if (!child) throw new Error(`${parent.repository} does not list ${digest}, which an index that stays names.`);
          indexes.add(parent);
          parent.children.push(child);
          child.parents.push(parent);
        }
      });
    }
  }
  // An index can call another one an image.
  const inner = [...indexes].find(({ parents }) => parents.length > 0);
  if (inner) throw new Error(`${inner.repository} has an index inside another one, ${inner.digest}.`);
  return done.size;
}

/**
 * Decides what stays and what this run deletes: first manifests with no tag, parent or child, then the oldest
 * groups. Throws when it cannot be sure that what production runs stays.
 */
async function planCleanup({ listings, productionCommit }, { now, limit, tools }) {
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
  const keepsTag = (tag) => keepsRelease.has(tag) || !KNOWN_TAG.test(tag);
  const stays = ({ tags, updatedAt }) => updatedAt >= now - MINIMUM_AGE_DAYS * DAY || tags.some(keepsTag);

  let read = 0;
  for (const listing of listings) read += await connectKeptImages(listing, stays, tools);
  tools.log(`Read ${read} manifests that stay from the registry.`);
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
      const target = [repository, planned.digest, `--registry=${REGISTRY}`];
      await tools.output("doctl", ["registry", "repository", "delete-manifest", ...target, "--force"]);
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
    readManifests,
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
    if (mode === "apply" && env.GITHUB_WORKFLOW_REF !== WORKFLOW) {
      throw new Error("Registry cleanup deletes only in its GitHub workflow on main. Use --dry-run=true here.");
    }
    const marker = await tools.output("git", ["ls-remote", "origin", "refs/heads/production"]);
    const listings = await Promise.all(REPOSITORIES.map((repository) => listManifests(tools, repository)));
    const plan = await planCleanup({ listings, productionCommit: marker.split("\t")[0] }, { now, limit, tools });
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
    ({ repository, kept, deletable, selected, estimatedBytes, oldestKeptRelease: oldest }) =>
      `| ${[repository, kept, deletable, selected, (estimatedBytes / 1e9).toFixed(2), oldest ? `${oldest.commit.slice(0, 10)}, ${oldest.taggedAt}` : "none"].join(" | ")} |`,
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
          "| Repository | Kept | Can be deleted | Selected | Estimated GB freed | Oldest kept release |",
          "| --- | --- | --- | --- | --- | --- |",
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
