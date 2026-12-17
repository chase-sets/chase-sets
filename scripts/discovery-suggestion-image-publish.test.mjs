import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadImageSources, mirrorReference } from "./ci-image-sources.mjs";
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
const workflow = () => parseYaml(readFileSync(".github/workflows/discovery-suggestion-image-publish.yml", "utf8"));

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
  const configWithoutEntrypoint = { User: "65532:65532", Cmd: ["/usr/local/bin/corten-discovery-api"] };
  expect(() => verifyTestedImage([{ ...inspected, Config: configWithoutEntrypoint }], id)).not.toThrow();
  expect(() =>
    verifyTestedImage([{ ...inspected, Config: { ...configWithoutEntrypoint, Entrypoint: [] } }], id),
  ).not.toThrow();
  for (const row of [
    { ...inspected, Id: other },
    { ...inspected, Architecture: "arm64" },
    { ...inspected, Config: { ...inspected.Config, User: "0" } },
    { ...inspected, Config: { ...inspected.Config, Cmd: ["sh"] } },
    { ...inspected, Config: { ...configWithoutEntrypoint, Entrypoint: ["/bin/sh"] } },
    { ...inspected, Config: { ...configWithoutEntrypoint, Entrypoint: "" } },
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

it("keeps denied dispatches out of the registry group and schedules only proved, admitted publishes", () => {
  const definition = workflow();
  const { admit, prove, publish } = definition.jobs;
  expect(Object.keys(definition.on)).toEqual(["workflow_dispatch"]);
  expect(definition).not.toHaveProperty("concurrency");
  expect(admit).not.toHaveProperty("concurrency");
  expect(prove).not.toHaveProperty("concurrency");
  expect(prove.needs).toBe("admit");
  expect(publish.needs).toEqual(["admit", "prove"]);
  expect(publish.if).toBe("${{ needs.admit.result == 'success' && needs.prove.result == 'success' }}");
  expect(publish.concurrency).toEqual({ group: "platform-registry-mutation", "cancel-in-progress": false });
  expect(admit.env).toEqual({ CONFIRM: "${{ inputs.confirm }}", PROTECTED_REF: "${{ github.ref_protected }}" });

  const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
  const admitted = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "chase-sets/chase-sets",
    GITHUB_REF: "refs/heads/main",
    PROTECTED_REF: "true",
    CONFIRM: "publish fixed Discovery rehearsal image",
  };
  const exit = (overrides) => {
    const { error, status } = spawnSync(bash, ["--noprofile", "--norc"], {
      input: admit.steps[0].run,
      env: { ...process.env, BASH_ENV: "", ...admitted, ...overrides },
      windowsHide: true,
    });
    if (error) throw error;
    return status;
  };
  expect(exit({})).toBe(0);
  for (const wrong of [
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REPOSITORY: "fork/chase-sets" },
    { GITHUB_REF: "refs/heads/not-main" },
    { PROTECTED_REF: "false" },
    { CONFIRM: "" },
    { CONFIRM: "Publish fixed Discovery rehearsal image" },
  ]) {
    expect(exit(wrong)).toBe(1);
  }
});

it("builds and checks every host probe before building the candidate image", () => {
  const { run } = workflow().jobs.prove.steps.find((step) => step.id === "fixture");
  const preflight = run.split("docker buildx build")[0];
  expect(preflight).toMatch(
    /cargo build --manifest-path deployables\/corten-pilot\/Cargo\.toml \\\n\s*--locked --target-dir "\$target" -p corten-discovery-api --example corten_suggestion_parity/,
  );
  for (const probe of ["suggestion_parity", "native_suggestion_parity", "corten_suggestion_parity"]) {
    expect(preflight).toContain(`-x "$target/debug/examples/${probe}"`);
  }
});

it("boots the mirrored builder only for proof and checks the standalone inspector before publishing", () => {
  const { prove, publish } = workflow().jobs;
  const builders = (job) => job.steps.filter((step) => step.uses?.startsWith("docker/setup-buildx-action@"));
  const buildkit = loadImageSources().find((entry) => entry.id === "buildkit");
  expect(builders(prove).map((step) => step.with?.["driver-opts"])).toEqual([`image=${mirrorReference(buildkit)}`]);
  expect(builders(publish)).toHaveLength(0);
  const commands = publish.steps.map((step) => step.run).join("\n");
  const check = commands.indexOf("buildx imagetools inspect --help");
  expect(check).toBeGreaterThan(-1);
  expect(check).toBeLessThan(commands.indexOf("doctl registry login"));
});

it("wires one proved image to one single-platform write without exposing registry credentials to proof", () => {
  const { prove, publish } = workflow().jobs;
  const proof = prove.steps.find((step) => step.id === "fixture");
  expect(prove.steps[0].with.ref).toBe(SOURCE);
  expect(proof.run).toContain('DISCOVERY_SUGGESTION_PARITY_IMAGE_ID="$image_id"');
  expect(proof.run).toContain("Packaged Corten image retained one login");
  expect(JSON.stringify(prove)).not.toContain("secrets.");
  expect(publish.environment).toBe("staging");
  const commands = publish.steps.flatMap((step) => (step.run ? [step.run] : [])).join("\n");
  expect(commands).not.toMatch(/buildx build|kubectl|helm|DATABASE_URL|secrets\.DIGITALOCEAN_ACCESS_TOKEN/);
  expect(commands.match(/^\s*docker (?:image )?push\b.*$/gm)?.map((line) => line.trim())).toEqual([
    'docker image push --platform linux/amd64 "$tag" > /dev/null 2>&1',
  ]);
  const ordered = [
    'archive "$actual_sha" "$ARCHIVE_SHA"',
    "docker image load",
    'inspect "$RUNNER_TEMP/discovery-loaded-image.json" "$IMAGE_ID"',
    "assert-writable --registry=chase-sets",
    'docker tag "$IMAGE_ID" "$tag"',
    ".mjs preflight",
    'docker image push --platform linux/amd64 "$tag"',
    'imagetools inspect --raw "$tag"',
    ".mjs receipt",
  ];
  let previous = -1;
  for (const text of ordered) {
    const current = commands.indexOf(text);
    expect(current).toBeGreaterThan(previous);
    previous = current;
  }
});
