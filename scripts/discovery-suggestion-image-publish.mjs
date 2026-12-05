import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const SOURCE = "4ee2acf7435017f25ecff3120e7588efe1226b80";
const REGISTRY = "chase-sets";
const REPOSITORY = "chase-sets-corten-discovery-api";
const IMAGE = `registry.digitalocean.com/${REGISTRY}/${REPOSITORY}`;
const PLATFORM = "linux/amd64";
const API = "https://api.digitalocean.com";
const identityPath = "/v2/registry";
const reposPath = `${identityPath}/${REGISTRY}/repositoriesV2?page=1&per_page=200`;
const tagsPath = `${identityPath}/${REGISTRY}/repositories/${REPOSITORY}/tags?page=1&per_page=200`;
const hex = /^[0-9a-f]{64}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const tagName = /^[\w][\w.-]{0,127}$/;
const manifestMediaTypes = new Map([
  ["application/vnd.oci.image.manifest.v1+json", "application/vnd.oci.image.config.v1+json"],
  ["application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.container.image.v1+json"],
]);
const layerMediaTypes = new Set([
  "application/vnd.oci.image.layer.v1.tar",
  "application/vnd.oci.image.layer.v1.tar+gzip",
  "application/vnd.oci.image.layer.v1.tar+zstd",
  "application/vnd.docker.image.rootfs.diff.tar.gzip",
]);

const object = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function requireProof(condition, message) {
  if (!condition) throw new Error(message);
}

function completeList(response, key, identity, validRow) {
  const rows = response?.[key];
  const links = response?.links;
  const pages = links?.pages;
  // This publisher has no pagination workflow. No omitted row may constitute proof of absence.
  requireProof(
    Array.isArray(rows) &&
      response.meta?.total === rows.length &&
      rows.length <= 200 &&
      (links === undefined || object(links)) &&
      (pages === undefined || (object(pages) && Object.keys(pages).length === 0)) &&
      rows.every(validRow) &&
      new Set(rows.map((row) => row[identity])).size === rows.length,
    "Registry listing is incomplete, ambiguous, or for the wrong target.",
  );
  return rows;
}

export async function lookupFixedTag(read) {
  const identity = await read(identityPath);
  requireProof(identity?.registry?.name === REGISTRY, "Registry identity does not match the fixed target.");
  const repos = completeList(await read(reposPath), "repositories", "name", (row) => {
    return object(row) && row.registry_name === REGISTRY && typeof row.name === "string" && row.name.length > 0;
  });
  if (!repos.some(({ name }) => name === REPOSITORY)) return null;

  const tags = completeList(
    await read(tagsPath),
    "tags",
    "tag",
    (row) =>
      object(row) &&
      row.registry_name === REGISTRY &&
      row.repository === REPOSITORY &&
      matches(tagName, row.tag) &&
      matches(digest, row.manifest_digest),
  );
  return tags.find(({ tag }) => tag === SOURCE)?.manifest_digest ?? null;
}

export function fixedRegistryRead(fetchResponse, token) {
  requireProof(typeof token === "string" && token.length > 0, "Registry credential was not configured.");
  return async (path) => {
    requireProof([identityPath, reposPath, tagsPath].includes(path), "Registry request was outside the fixed target.");
    try {
      const result = await fetchResponse(`${API}${path}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (result.status === 200) return await result.json();
    } catch {
      // Provider or transport errors may contain credentials. Never print them.
    }
    throw new Error("Registry did not return an authoritative listing.");
  };
}

export async function assertUnusedTag(read) {
  requireProof(
    (await lookupFixedTag(read)) === null,
    "Fixed tag already exists; publisher never replaces or reuses it.",
  );
}

export function verifyTestedImage(inspect, imageId) {
  // Docker can omit an unset Entrypoint from image inspect.
  const entrypoint = inspect?.[0]?.Config?.Entrypoint;
  requireProof(
    matches(digest, imageId) &&
      Array.isArray(inspect) &&
      inspect.length === 1 &&
      inspect[0]?.Id === imageId &&
      inspect[0].Os === "linux" &&
      inspect[0].Architecture === "amd64" &&
      !inspect[0].Variant &&
      inspect[0].Config?.User === "65532:65532" &&
      (entrypoint === undefined || entrypoint === null || (Array.isArray(entrypoint) && entrypoint.length === 0)) &&
      JSON.stringify(inspect[0].Config.Cmd) === '["/usr/local/bin/corten-discovery-api"]',
    "Local image does not match the required tested config and platform.",
  );
}

export function verifyArchiveHash(actual, expected) {
  requireProof(matches(hex, actual) && actual === expected, "Image archive does not match the proof job.");
}

export function publicationReceipt(raw, manifestDigest, testedImageId) {
  requireProof(matches(digest, testedImageId), "Missing tested image config ID.");
  requireProof(
    matches(digest, manifestDigest) && `sha256:${createHash("sha256").update(raw).digest("hex")}` === manifestDigest,
    "Registry manifest bytes do not match the fixed tag digest.",
  );
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new Error("Registry manifest is not valid UTF-8 JSON.");
  }
  const configType = manifestMediaTypes.get(manifest?.mediaType);
  const descriptor = (value) =>
    object(value) &&
    matches(digest, value.digest) &&
    Number.isSafeInteger(value.size) &&
    value.size > 0 &&
    !("urls" in value) &&
    !("data" in value);
  requireProof(
    manifest?.schemaVersion === 2 &&
      configType &&
      !("manifests" in manifest) &&
      !("subject" in manifest) &&
      !("artifactType" in manifest) &&
      descriptor(manifest.config) &&
      manifest.config.mediaType === configType &&
      manifest.config.digest === testedImageId &&
      Array.isArray(manifest.layers) &&
      manifest.layers.length > 0 &&
      manifest.layers.every((layer) => descriptor(layer) && layerMediaTypes.has(layer.mediaType)),
    "Registry object is not a single image bound to the tested config.",
  );
  return {
    source: SOURCE,
    tag: `${IMAGE}:${SOURCE}`,
    image: `${IMAGE}@${manifestDigest}`,
    platform: PLATFORM,
    configId: testedImageId,
  };
}

async function main([mode, ...args]) {
  switch (mode) {
    case "target":
      console.log(`${IMAGE}:${SOURCE}`);
      return;
    case "inspect":
      verifyTestedImage(JSON.parse(await readFile(args[0], "utf8")), args[1]);
      return;
    case "archive":
      verifyArchiveHash(...args);
      return;
    case "preflight":
      await assertUnusedTag(fixedRegistryRead(fetch, process.env.DIGITALOCEAN_ACCESS_TOKEN));
      return;
    case "digest": {
      const value = await lookupFixedTag(fixedRegistryRead(fetch, process.env.DIGITALOCEAN_ACCESS_TOKEN));
      requireProof(value !== null, "The fixed tag is not visible after publication.");
      console.log(value);
      return;
    }
    case "receipt": {
      const receipt = publicationReceipt(await readFile(args[0]), args[1], args[2]);
      await writeFile(args[3], `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
      return;
    }
    default:
      throw new Error("Unknown Discovery publisher operation.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    // Do not emit provider errors, remote payloads, or environment data to the workflow logs.
    console.error("Discovery image publisher refused the requested operation.");
    process.exitCode = 1;
  });
}
