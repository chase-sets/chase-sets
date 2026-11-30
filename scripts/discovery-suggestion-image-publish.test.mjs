import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  SOURCE,
  assertUnusedTag,
  fixedRegistryRead,
  lookupFixedTag,
  publicationReceipt,
  verifyArchiveHash,
  verifyTestedImage,
} from "./discovery-suggestion-image-publish.mjs";

const registry = "chase-sets";
const repository = "chase-sets-corten-discovery-api";
const image = "registry.digitalocean.com/" + registry + "/" + repository;
const id = "sha256:" + "b".repeat(64);
const other = "sha256:" + "c".repeat(64);
const identity = { registry: { name: registry } };
const repo = { name: repository, registry_name: registry };
const tag = { tag: SOURCE, registry_name: registry, repository, manifest_digest: other };
const list = (key, rows) => ({ [key]: rows, meta: { total: rows.length } });
const reads =
  (...responses) =>
  async () => {
    if (responses.length === 0) throw new Error("Unexpected provider request");
    return responses.shift();
  };
const sha = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

it("proves absence from a complete listing and refuses any collision", async () => {
  await expect(assertUnusedTag(reads(identity, list("repositories", [])))).resolves.toBeUndefined();
  const repos = list("repositories", [repo]);
  await expect(lookupFixedTag(reads(identity, repos, list("tags", [{ ...tag, tag: "other" }])))).resolves.toBeNull();
  await expect(lookupFixedTag(reads(identity, repos, list("tags", [tag])))).resolves.toBe(other);
  await expect(assertUnusedTag(reads(identity, repos, list("tags", [tag])))).rejects.toThrow(
    "never replaces or reuses",
  );
});

it("refuses incomplete, duplicated, malformed or wrongly scoped listings", async () => {
  for (const rows of [
    { repositories: [] },
    { repositories: [], meta: { total: 1 } },
    { ...list("repositories", []), links: { pages: { next: "another page" } } },
    { ...list("repositories", []), links: { pages: { next: false } } },
    list("repositories", [{ ...repo, registry_name: "wrong" }]),
    list("repositories", [repo, repo]),
  ]) {
    await expect(lookupFixedTag(reads(identity, rows))).rejects.toThrow("listing");
  }
  for (const rows of [
    list("tags", [tag, tag]),
    list("tags", [{ ...tag, repository: "wrong" }]),
    list("tags", [{ ...tag, manifest_digest: "not-a-digest" }]),
  ]) {
    await expect(lookupFixedTag(reads(identity, list("repositories", [repo]), rows))).rejects.toThrow("listing");
  }
  await expect(lookupFixedTag(reads({ registry: { name: "wrong" } }))).rejects.toThrow("identity");
});

it("does not treat auth failure, 404, throttling, outage, redirect or malformed JSON as absence", async () => {
  for (const status of [301, 401, 403, 404, 429, 503]) {
    const request = async (url, opts) => {
      expect(url).toBe("https://api.digitalocean.com/v2/registry");
      expect(opts.redirect).toBe("error");
      return { status };
    };
    await expect(assertUnusedTag(fixedRegistryRead(request, "synthetic"))).rejects.toThrow("authoritative listing");
  }
  const request = async () => ({
    status: 200,
    json() {
      throw new Error("synthetic diagnostic marker");
    },
  });
  const read = fixedRegistryRead(request, "synthetic");
  await expect(assertUnusedTag(read)).rejects.toThrow(/^Registry did not return an authoritative listing\.$/);
  await expect(read("@wrong.invalid")).rejects.toThrow("outside the fixed target");
});

it("requires the exact archive, config, platform, user and command on load", () => {
  const hash = "a".repeat(64);
  const inspected = {
    Id: id,
    Os: "linux",
    Architecture: "amd64",
    Config: { User: "65532:65532", Entrypoint: null, Cmd: ["/usr/local/bin/corten-discovery-api"] },
  };
  expect(() => verifyArchiveHash(hash, hash)).not.toThrow();
  expect(() => verifyArchiveHash("b".repeat(64), hash)).toThrow("archive");
  expect(() => verifyTestedImage([inspected], id)).not.toThrow();
  for (const row of [
    { ...inspected, Id: other },
    { ...inspected, Architecture: "arm64" },
    { ...inspected, Config: { ...inspected.Config, User: "0" } },
    { ...inspected, Config: { ...inspected.Config, Cmd: ["sh"] } },
  ]) {
    expect(() => verifyTestedImage([row], id)).toThrow("tested config and platform");
  }
});

const manifest = {
  schemaVersion: 2,
  mediaType: "application/vnd.oci.image.manifest.v1+json",
  config: { digest: id, size: 123, mediaType: "application/vnd.oci.image.config.v1+json" },
  layers: [{ digest: other, size: 456, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" }],
};

it("binds raw bytes and tested config to the immutable digest", () => {
  const raw = Buffer.from(JSON.stringify(manifest));
  const digest = sha(raw);
  expect(publicationReceipt(raw, digest, id)).toEqual({
    source: SOURCE,
    tag: image + ":" + SOURCE,
    image: image + "@" + digest,
    platform: "linux/amd64",
    configId: id,
  });
  expect(() => publicationReceipt(Buffer.concat([raw, Buffer.from("\n")]), digest, id)).toThrow("manifest bytes");
  expect(() => publicationReceipt(raw, digest, other)).toThrow("tested config");
  const docker = {
    ...manifest,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { ...manifest.config, mediaType: "application/vnd.docker.container.image.v1+json" },
    layers: [{ ...manifest.layers[0], mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip" }],
  };
  const dockerRaw = Buffer.from(JSON.stringify(docker));
  expect(publicationReceipt(dockerRaw, sha(dockerRaw), id).configId).toBe(id);
});

it("rejects indexes, attestations, empty, inline or foreign layers even with matching raw bytes", () => {
  for (const candidate of [
    { ...manifest, mediaType: "application/vnd.oci.image.index.v1+json" },
    { ...manifest, subject: manifest.config },
    { ...manifest, layers: [] },
    { ...manifest, layers: [{ ...manifest.layers[0], data: "inline" }] },
    { ...manifest, layers: [{ ...manifest.layers[0], urls: ["https://wrong.invalid"] }] },
  ]) {
    const raw = Buffer.from(JSON.stringify(candidate));
    expect(() => publicationReceipt(raw, sha(raw), id)).toThrow("not a single image");
  }
});

it("wires one proved image to one guarded write and keeps proof free of registry credentials", () => {
  const workflow = readFileSync(".github/workflows/discovery-suggestion-image-publish.yml", "utf8");
  const [proof, publish] = workflow.split("\n  publish:");
  expect(proof).toContain("ref: " + SOURCE);
  expect(proof).toContain("group: platform-registry-mutation");
  expect(proof).toContain('DISCOVERY_SUGGESTION_PARITY_IMAGE_ID="$image_id"');
  expect(proof).toContain("Packaged Corten image retained one login");
  expect(proof).not.toContain("secrets.");
  expect(publish).toContain("needs: prove");
  expect(publish).toContain("environment: staging");
  expect(publish).not.toMatch(/buildx build|kubectl|helm|DATABASE_URL|secrets\.DIGITALOCEAN_ACCESS_TOKEN/);
  const ordered = [
    'archive "$actual_sha" "$ARCHIVE_SHA"',
    "docker image load",
    'inspect "$RUNNER_TEMP/discovery-loaded-image.json" "$IMAGE_ID"',
    "assert-writable --registry=chase-sets",
    'docker tag "$IMAGE_ID" "$tag"',
    ".mjs preflight",
    'docker push "$tag"',
    'imagetools inspect --raw "$tag"',
    ".mjs receipt",
  ];
  let previous = -1;
  for (const text of ordered) {
    const current = publish.indexOf(text);
    expect(current).toBeGreaterThan(previous);
    previous = current;
  }
});
