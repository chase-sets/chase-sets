import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_MANIFESTS_PER_RUN,
  MINIMUM_AGE_DAYS,
  PREVIEW_DAYS,
  PRODUCTION_WITHIN,
  RELEASES_TO_KEEP,
  REPOSITORIES,
  cleanRegistry,
  parseArguments,
  commandOutput,
  summarize,
  validateDigitalOceanRegistryCleanupRecord,
} from "./digitalocean-registry-cleanup.mjs";
import {
  ACTIVE_GC_NOT_FOUND_PHRASE,
  assertRegistryWritable,
  parseGarbageCollectionRecord,
  parseStartedGarbageCollection,
  waitForRegistryGarbageCollection,
} from "./digitalocean-registry-gc-gate.mjs";

const NOW = Date.parse("2027-01-02T12:00:00.000Z");
const HOUR = 3_600_000;
const [platform, admin] = REPOSITORIES;
const commit = (release) => release.toString(16).padStart(40, "0");
const digestOf = (name) => `sha256:${createHash("sha256").update(name).digest("hex")}`;

/**
 * A registry with one release every six hours, number 1 the newest: in every repository an index with two images.
 * It refuses to delete an image that an index still names.
 */
function fakeRegistry({ releases = RELEASES_TO_KEEP + 2, production = 1 } = {}) {
  const repositories = new Map(REPOSITORIES.map((name) => [name, new Map()]));
  const calls = [];
  const fake = {
    production: commit(production),
    calls,
    deletions: () => calls.filter(([, , , action]) => action === "delete-manifest").map(([, , , , , digest]) => digest),
    // What `doctl` answers can be changed per listing, and a deletion can be refused or watched.
    listed: (manifests) => manifests,
    onDelete: () => {},
    get: (repository, name) => repositories.get(repository).get(digestOf(`${repository} ${name}`)),
    put(repository, name, { ageHours, tags = [], children = [] }) {
      const digest = digestOf(`${repository} ${name}`);
      const parts = children.map((child) => fake.put(repository, child, { ageHours }));
      const own = parts.length > 0 ? parts : [digestOf(`${repository} ${name} layer`)];
      repositories.get(repository).set(digest, {
        digest,
        tags,
        updated_at: new Date(NOW - ageHours * HOUR).toISOString(),
        blobs: [digest, ...own].map((blob) => ({ digest: blob, compressed_size_bytes: 1_000_000 })),
      });
      return digest;
    },
    remove: (repository, name) => repositories.get(repository).delete(digestOf(`${repository} ${name}`)),
    names: (repository, names) => names.filter((name) => fake.get(repository, name)),
    async output(command, args) {
      calls.push([command, ...args]);
      if (command === "git") return `${fake.production}\trefs/heads/production\n`;
      const [, , action, repository, digest] = args;
      const manifests = repositories.get(repository);
      if (action === "list-manifests") return JSON.stringify(fake.listed([...manifests.values()], repository));
      if (action !== "delete-manifest") throw new Error(`Unexpected command: ${args.join(" ")}`);
      fake.onDelete(digest);
      const parent = [...manifests.values()].find(
        (other) => other.digest !== digest && other.blobs.some((blob) => blob.digest === digest),
      );
      if (parent) throw new Error(`${digest} is still part of ${parent.digest}.`);
      if (!manifests.delete(digest)) throw new Error(`${digest} is not in ${repository}.`);
      return "";
    },
  };
  for (let release = 1; release <= releases; release += 1) {
    for (const repository of REPOSITORIES) {
      fake.put(repository, `r${release}`, {
        ageHours: release * 6,
        tags: [commit(release)],
        children: [`r${release} image`, `r${release} attestation`],
      });
    }
  }
  return fake;
}

const family = (release) => [`r${release}`, `r${release} image`, `r${release} attestation`];

async function clean(fake, options = {}) {
  const record = await cleanRegistry(
    { dryRun: false, ...options },
    { output: fake.output, env: { GITHUB_ACTIONS: "true" }, now: NOW, log: () => {} },
  );
  expect(validateDigitalOceanRegistryCleanupRecord(record)).toEqual([]);
  return record;
}

describe("registry cleanup", () => {
  it("keeps the newest releases whole in every repository and deletes the older ones", async () => {
    const fake = fakeRegistry();
    const record = await clean(fake);
    expect(record).toMatchObject({ result: "success", errors: [], mode: "apply", productionPlace: 1 });
    for (const repository of REPOSITORIES) {
      expect(fake.names(repository, family(1))).toEqual(family(1));
      expect(fake.names(repository, family(RELEASES_TO_KEEP))).toEqual(family(RELEASES_TO_KEEP));
      expect(fake.names(repository, [...family(RELEASES_TO_KEEP + 1), ...family(RELEASES_TO_KEEP + 2)])).toEqual([]);
    }
    expect(record.deleted).toEqual(record.selected);
    expect(record.deleted).toHaveLength(2 * 3 * REPOSITORIES.length);
  });

  it("writes nothing to the registry in a dry run and says what a cleanup would do", async () => {
    const fake = fakeRegistry();
    fake.put(platform, "leftover", { ageHours: 24 * 30 });
    const record = await clean(fake, { dryRun: true });
    expect(record).toMatchObject({ result: "success", mode: "dry-run", deleted: [] });
    expect(record.selected).toHaveLength(1 + 2 * 3 * REPOSITORIES.length);
    const reads = new Set(fake.calls.map(([command, first, second]) => [command, first, second].join(" ")));
    expect([...reads]).toEqual(["git ls-remote origin", "doctl registry repository"]);
    expect(fake.calls.filter(([command, , , action]) => command === "doctl" && action !== "list-manifests")).toEqual(
      [],
    );

    const oldest = { commit: commit(RELEASES_TO_KEEP), taggedAt: new Date(NOW - RELEASES_TO_KEEP * 6 * HOUR) };
    expect(record.repositories[0]).toEqual({
      repository: platform,
      kept: RELEASES_TO_KEEP * 3,
      deletable: 7,
      deletableAlone: 1,
      selected: 7,
      // Each of two releases has an index and two images with a layer each; the leftover has itself and a layer.
      estimatedBytes: 12_000_000,
      oldestKeptRelease: { commit: oldest.commit, taggedAt: oldest.taggedAt.toISOString() },
    });
    const summary = summarize(record);
    expect(summary).toContain(`- Production's release: number 1 of ${RELEASES_TO_KEEP + 2}, newest first`);
    expect(summary).toContain(
      `| ${platform} | ${RELEASES_TO_KEEP * 3} | 7 | 1 | 7 | 0.01 | ${oldest.commit.slice(0, 10)}, ${oldest.taggedAt.toISOString()} |`,
    );
  });

  it("starts with manifests that have no tag, parent or child, then takes the oldest families whole", async () => {
    const build = () => {
      const fake = fakeRegistry();
      fake.put(admin, "newer leftover", { ageHours: 24 * 5 });
      fake.put(platform, "older leftover", { ageHours: 24 * 9, tags: [""] });
      return fake;
    };
    const leftovers = [digestOf(`${platform} older leftover`), digestOf(`${admin} newer leftover`)];
    for (const [limit, expected] of [
      [1, leftovers.slice(0, 1)],
      // Two more would split the next family.
      [4, leftovers],
      [5, [...leftovers, ...family(RELEASES_TO_KEEP + 2).map((name) => digestOf(`${platform} ${name}`))]],
    ]) {
      const fake = build();
      expect((await clean(fake, { limit })).limit).toBe(limit);
      expect(fake.deletions()).toEqual(expected);
    }
  });

  it("keeps young manifests, recent previews and every manifest with a tag it does not know", async () => {
    const fake = fakeRegistry();
    const old = { ageHours: 24 * 100 };
    const preview = `pr-12-${commit(999)}`;
    fake.put(platform, "young", { ageHours: MINIMUM_AGE_DAYS * 24 - 1 });
    fake.put(platform, "recent preview", { ageHours: PREVIEW_DAYS * 24 - 1, tags: [preview] });
    fake.put(platform, "old preview", { ageHours: PREVIEW_DAYS * 24 + 1, tags: [preview] });
    fake.put(platform, "old tree", { ...old, tags: [`tree-${commit(998)}`] });
    fake.put(platform, "unknown", { ...old, tags: [commit(997), "keep-this"], children: ["unknown image"] });
    fake.put(platform, "release alias", {
      ...old,
      tags: ["release-20261228-0000000000", commit(2)],
      children: ["part"],
    });
    // An image can be tagged itself. Then the index that names it stays too.
    fake.put(platform, "parent", { ...old, tags: [commit(996)], children: ["tagged image", "its sibling"] });
    fake.get(platform, "tagged image").tags = [commit(3)];
    await clean(fake);

    const kept = ["young", "recent preview", "unknown", "unknown image", "release alias", "part"];
    kept.push("parent", "tagged image", "its sibling");
    expect(fake.names(platform, [...kept, "old preview", "old tree"])).toEqual(kept);
  });

  it.each([
    [
      "production's release has no image",
      (fake) => (fake.production = commit(5000)),
      "Production's release is not among",
    ],
    [
      "production runs a release that is nearly too old",
      (fake) => (fake.production = commit(PRODUCTION_WITHIN + 1)),
      `Production's release is number ${PRODUCTION_WITHIN + 1} among`,
    ],
    [
      "a repository lists nothing",
      (fake) => (fake.listed = (all, repository) => (repository === admin ? [] : all)),
      `${admin} listed no manifests.`,
    ],
    [
      "a manifest has no digest",
      (fake) => (fake.listed = (all) => [...all, { updated_at: new Date(NOW).toISOString() }]),
      "without a digest or a date",
    ],
    [
      "a manifest has no date",
      (fake) => (fake.listed = (all) => all.map(({ digest, blobs, tags }) => ({ digest, blobs, tags }))),
      "without a digest or a date",
    ],
    [
      "the listing stops naming what an index contains",
      (fake) => (fake.listed = (all) => all.map((manifest) => ({ ...manifest, blobs: null }))),
      "lists no child of the kept index",
    ],
  ])("deletes nothing when %s", async (_name, change, message) => {
    const fake = fakeRegistry();
    change(fake);
    const record = await clean(fake);
    expect(record.result).toBe("failure");
    expect(record.errors[0]).toContain(message);
    expect(fake.deletions()).toEqual([]);
  });

  it("keeps the images of an index that one of the two listings missed", async () => {
    const fake = fakeRegistry();
    let reads = 0;
    const hidden = fake.get(admin, "r100").digest;
    fake.listed = (all, repository) => {
      if (repository !== admin) return all;
      reads += 1;
      return reads % 2 === 1 ? all.filter(({ digest }) => digest !== hidden) : all;
    };
    expect((await clean(fake)).result).toBe("success");
    expect(fake.names(admin, family(100))).toEqual(family(100));
  });

  it("stops at the first failed deletion, so an index that stays keeps its images", async () => {
    const fake = fakeRegistry();
    const refused = fake.get(admin, `r${RELEASES_TO_KEEP + 2}`).digest;
    fake.onDelete = (digest) => {
      if (digest === refused) throw new Error("doctl registry repository delete-manifest failed (500).");
    };
    const record = await clean(fake);
    expect(record).toMatchObject({
      result: "failure",
      errors: ["doctl registry repository delete-manifest failed (500)."],
    });
    expect(record.deleted).toHaveLength(3);
    expect(fake.deletions().at(-1)).toBe(refused);
    expect(fake.names(admin, family(RELEASES_TO_KEEP + 2))).toEqual(family(RELEASES_TO_KEEP + 2));
  });

  describe("while it deletes", () => {
    // Enough old releases for a second round.
    const many = () => fakeRegistry({ releases: RELEASES_TO_KEEP + 30 });
    const total = 30 * 3 * REPOSITORIES.length;
    const afterFirst = (fake, change) => {
      fake.onDelete = () => {
        fake.onDelete = () => {};
        change();
      };
    };

    it("leaves what gained a tag, and adds nothing that became old meanwhile", async () => {
      const fake = many();
      afterFirst(fake, () => {
        fake.get(admin, `r${RELEASES_TO_KEEP + 1}`).tags.push("keep-this");
        for (const repository of REPOSITORIES) {
          fake.put(repository, "new", { ageHours: 0, tags: [commit(9999)], children: ["new image"] });
        }
      });
      const record = await clean(fake);
      expect(record.result).toBe("success");
      expect(record.selected).toHaveLength(total);
      expect(record.deleted).toHaveLength(total - 3);
      expect(fake.names(admin, family(RELEASES_TO_KEEP + 1))).toEqual(family(RELEASES_TO_KEEP + 1));
      expect(fake.names(admin, family(RELEASES_TO_KEEP))).toEqual(family(RELEASES_TO_KEEP));
    });

    it("stops when a manifest that had to stay is gone", async () => {
      const fake = many();
      afterFirst(fake, () => fake.remove(admin, "r7 attestation"));
      const record = await clean(fake);
      expect(record.errors).toEqual(["The registry no longer lists 1 manifest(s) that had to stay."]);
      expect(record.deleted.length).toBeLessThan(total);
    });
  });

  it("deletes only in GitHub Actions", async () => {
    const fake = fakeRegistry();
    const record = await cleanRegistry({ dryRun: false }, { output: fake.output, env: {}, now: NOW });
    expect(record).toMatchObject({ result: "failure", deleted: [] });
    expect(record.errors[0]).toContain("deletes only in GitHub Actions");
    expect(fake.calls).toEqual([]);
  });

  it("reads exact arguments, and a limit can only be lowered", () => {
    expect(parseArguments(["--dry-run=true", "--limit="])).toEqual({ dryRun: true, limit: MAX_MANIFESTS_PER_RUN });
    expect(parseArguments(["--dry-run=false", "--limit=20", "--out=a.json"])).toEqual({
      dryRun: false,
      limit: 20,
      out: "a.json",
    });
    for (const limit of ["0", "-1", "1.5", "many", String(MAX_MANIFESTS_PER_RUN + 1), "Infinity"]) {
      expect(() => parseArguments(["--dry-run=false", `--limit=${limit}`])).toThrow("--limit must be");
    }
    for (const mode of [[], ["--dry-run="], ["--dry-run=TRUE"]]) {
      expect(() => parseArguments(mode)).toThrow("--dry-run must be");
    }
    for (const extra of ["--dry-run", "--dry-run=false", "--limits=20", "cleanup"]) {
      expect(() => parseArguments(["--dry-run=true", extra])).toThrow("Unknown or repeated argument");
    }
  });

  it("names a failed command and its status, never what it printed", async () => {
    await inDirectory(async (directory) => {
      const script = join(directory, "fails.mjs");
      writeFileSync(
        script,
        'console.error("Error: GET https://example.invalid: 401 (request x) secret"); process.exit(1);',
      );
      await expect(commandOutput(process.execPath, [script])).rejects.toThrow(`${script} failed (401).`);
    });
  });

  it("writes a valid record and fails when the registry cannot be read", async () => {
    await inDirectory((directory) => {
      const recordPath = join(directory, "record.json");
      const result = spawnSync(
        process.execPath,
        ["./scripts/digitalocean-registry-cleanup.mjs", "--dry-run=true", `--out=${recordPath}`],
        // Neither Git nor doctl is on this path.
        { encoding: "utf8", env: { PATH: directory, SystemRoot: process.env.SystemRoot ?? "" }, windowsHide: true },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("- Result: failure");
      expect(JSON.parse(readFileSync(recordPath, "utf8")).errors[0]).toContain("git ls-remote origin");
      expect(validateFile(recordPath)).toMatchObject({ status: 0 });
    });
  });

  it("refuses a record that is not a cleanup's", async () => {
    await inDirectory((directory) => {
      const recordPath = join(directory, "record.json");
      writeFileSync(recordPath, JSON.stringify({ mode: "apply", result: "success", note: "not a cleanup" }));
      const result = validateFile(recordPath);
      expect(result).toMatchObject({ status: 1, stdout: "" });
      expect(result.stderr).toMatch(
        /^Registry cleanup canonical record failed validation \(\d+ field error\(s\)\)\.\r?\n$/,
      );
    });
  });
});

async function inDirectory(use) {
  const directory = mkdtempSync(join(tmpdir(), "registry-cleanup-"));
  try {
    await use(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function validateFile(recordPath) {
  return spawnSync(process.execPath, ["./scripts/digitalocean-registry-cleanup-record.mjs", `--record=${recordPath}`], {
    encoding: "utf8",
    windowsHide: true,
  });
}

describe("registry garbage collection gate", () => {
  it("accepts the doctl one-record array shape for active and start responses", () => {
    const raw = JSON.stringify([
      {
        uuid: "c5cf2bde-b606-4663-b6ec-7320b0f8b262",
        registry_name: "chase-sets",
        status: "scanning for unreferenced blobs",
      },
    ]);
    expect(parseGarbageCollectionRecord(raw, "chase-sets")).toMatchObject({
      kind: "active",
      uuid: "c5cf2bde-b606-4663-b6ec-7320b0f8b262",
      registry: "chase-sets",
    });
    expect(parseStartedGarbageCollection(raw, "chase-sets")).toBe("c5cf2bde-b606-4663-b6ec-7320b0f8b262");
    expect(parseGarbageCollectionRecord(JSON.stringify([]), "chase-sets").reason).toBe("malformed");
  });

  it("keeps provider errors and malformed observations in the wait until budget; m3 cannot spin", async () => {
    let nowValue = 0;
    let probes = 0;
    let sleeps = 0;
    const error = Object.assign(new Error("provider failure"), { stderr: "500 internal failure" });
    const result = await waitForRegistryGarbageCollection(
      { repository: "chase-sets", uuid: "c5cf2bde-b606-4663-b6ec-7320b0f8b262", maxWaitMs: 60_000 },
      {
        commandOutput: async () => {
          probes += 1;
          throw error;
        },
        now: () => nowValue,
        sleep: async (ms) => {
          sleeps += 1;
          if (sleeps > 2) throw new Error("m3 budget mutant exceeded bounded poll count");
          nowValue += ms;
        },
      },
    );
    expect(result).toMatchObject({ result: "refused", reason: "wait-timeout" });
    expect(probes).toBe(2);
    expect(sleeps).toBe(1);
    expect(result.records.every((record) => record.reason === "provider-error")).toBe(true);
  });

  it("polls malformed then active then exact-none before recording list success", async () => {
    const uuid = "c5cf2bde-b606-4663-b6ec-7320b0f8b262";
    let activeCalls = 0;
    let nowValue = 0;
    const sleeps = [];
    const result = await waitForRegistryGarbageCollection(
      { repository: "chase-sets", uuid, maxWaitMs: 180_000 },
      {
        commandOutput: async (_command, args) => {
          if (args[2] === "get-active") {
            activeCalls += 1;
            if (activeCalls === 1) return "{}";
            if (activeCalls === 2)
              return JSON.stringify([{ uuid, registry_name: "chase-sets", status: "deleting unreferenced blobs" }]);
            const error = new Error("none");
            error.stderr = `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}`;
            throw error;
          }
          return JSON.stringify([{ uuid, registry_name: "chase-sets", status: "succeeded" }]);
        },
        now: () => nowValue,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowValue += ms;
        },
      },
    );
    expect(result).toMatchObject({ result: "succeeded", reason: "terminal-succeeded" });
    expect(activeCalls).toBe(3);
    expect(sleeps).toEqual([60_000, 60_000]);
  });

  it("keeps a failed terminal list result classified after an error then exact-none", async () => {
    const uuid = "c5cf2bde-b606-4663-b6ec-7320b0f8b262";
    let activeCalls = 0;
    const result = await waitForRegistryGarbageCollection(
      { repository: "chase-sets", uuid, maxWaitMs: 60_000 },
      {
        commandOutput: async (_command, args) => {
          if (args[2] === "get-active") {
            activeCalls += 1;
            if (activeCalls === 1) throw Object.assign(new Error("provider"), { stderr: "401 unauthorized" });
            const error = new Error("none");
            error.stderr = `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}`;
            throw error;
          }
          return JSON.stringify([{ uuid, registry_name: "chase-sets", status: "failed" }]);
        },
        now: () => 0,
        sleep: async () => {},
      },
    );
    expect(result).toMatchObject({ result: "refused", reason: "terminal-failed", status: "failed" });
  });

  it("fails closed for active, malformed, unknown, timeout, and cancellation observations", async () => {
    const uuid = "c5cf2bde-b606-4663-b6ec-7320b0f8b262";
    const active = JSON.stringify([{ uuid, registry_name: "chase-sets", status: "scanning for unreferenced blobs" }]);
    let calls = 0;
    await expect(
      waitForRegistryGarbageCollection(
        { repository: "chase-sets", uuid, maxWaitMs: 1, pollIntervalMs: 0 },
        { commandOutput: async () => active, now: () => ++calls, sleep: async () => {} },
      ),
    ).resolves.toMatchObject({ result: "refused", reason: "wait-timeout" });

    await expect(
      assertRegistryWritable("chase-sets", {
        commandOutput: async () => JSON.stringify([{ uuid, registry_name: "chase-sets", status: "mystery" }]),
      }),
    ).resolves.toMatchObject({ result: "refused", reason: "active-garbage-collection", active: true });

    await expect(
      assertRegistryWritable("chase-sets", {
        commandOutput: async () => JSON.stringify([{ status: "scanning for unreferenced blobs" }]),
      }),
    ).resolves.toMatchObject({ result: "refused", reason: "malformed", active: false });

    await expect(
      waitForRegistryGarbageCollection(
        { repository: "chase-sets", uuid, maxWaitMs: 10, pollIntervalMs: 0 },
        { commandOutput: async () => active, now: () => 0, sleep: async () => {}, isCancelled: () => true },
      ),
    ).resolves.toMatchObject({ result: "refused", reason: "cancelled" });

    await expect(
      assertRegistryWritable("chase-sets", {
        commandOutput: async () => {
          const error = new Error("provider error");
          error.stderr = `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}`;
          throw error;
        },
      }),
    ).resolves.toMatchObject({ result: "writable", reason: "no-active-garbage-collection" });
  });
});
