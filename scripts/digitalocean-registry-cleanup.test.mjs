import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CHUNK,
  MAX_MANIFESTS_PER_RUN,
  MINIMUM_AGE_DAYS,
  PREVIEW_DAYS,
  PRODUCTION_WITHIN,
  RELEASES_TO_KEEP,
  REPOSITORIES,
  cleanRegistry,
  parseArguments,
  commandOutput,
  readRegistry,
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
const WORKFLOW_REF = "chase-sets/chase-sets/.github/workflows/platform-registry-cleanup.yml@refs/heads/main";
const [platform, admin] = REPOSITORIES;
const commit = (release) => release.toString(16).padStart(40, "0");
const digestOf = (repository, name) => `sha256:${createHash("sha256").update(`${repository} ${name}`).digest("hex")}`;

/** What one release leaves in a repository: an index and its images. */
const family = (repository, release) =>
  ["", " image", ...(repository === platform ? [] : [" attestation"])].map((part) => `r${release}${part}`);
const FAMILIES = REPOSITORIES.flatMap((repository) => family(repository, 1)).length;

/**
 * A registry with one release every six hours, number 1 the newest, and four days between the last one to keep and
 * the older ones. As in the real one, the platform's commit tag is
 * on the image and the other repositories' on the index. It refuses to delete an image that an index still names.
 */
function fakeRegistry({ releases = RELEASES_TO_KEEP + 2, production = 1 } = {}) {
  const repositories = new Map(REPOSITORIES.map((name) => [name, new Map()]));
  const calls = [];
  const fake = {
    production: commit(production),
    openPullRequests: "7\n8\n",
    now: NOW,
    calls,
    // What the commands answer can be changed, and a deletion can be refused or watched.
    listed: (manifests) => manifests,
    counted: (count) => count,
    onDelete: () => {},
    deletions: () => calls.filter(([, , , action]) => action === "delete-manifest").map(([, , , , , digest]) => digest),
    get: (repository, name) => repositories.get(repository).get(digestOf(repository, name)),
    put(repository, name, { ageHours, tags, children = [] }) {
      const digest = digestOf(repository, name);
      const parts = children.map((child) => fake.put(repository, child, { ageHours }));
      const own = parts.length > 0 ? parts : [digestOf(repository, `${name} layer`)];
      repositories.get(repository).set(digest, {
        digest,
        // The registry leaves the tags out when there are none.
        ...(tags && { tags }),
        updated_at: new Date(NOW - ageHours * HOUR).toISOString(),
        blobs: [digest, ...own].map((blob) => ({ digest: blob, compressed_size_bytes: 1_000_000 })),
      });
      return digest;
    },
    putRelease(release, ageHours) {
      for (const repository of REPOSITORIES) {
        const [index, ...images] = family(repository, release);
        const isPlatform = repository === platform;
        const tags = [isPlatform ? `release-${release}` : commit(release)];
        fake.put(repository, index, { ageHours, tags, children: images });
        if (isPlatform) fake.get(repository, images[0]).tags = [commit(release)];
      }
    },
    remove: (repository, name) => repositories.get(repository).delete(digestOf(repository, name)),
    rows: (repository) => repositories.get(repository),
    copy: (from, name, to) => repositories.get(to).set(digestOf(from, name), { ...fake.get(from, name) }),
    names: (repository, names) => names.filter((name) => fake.get(repository, name)),
    async read(path) {
      calls.push(["api", path]);
      if (path === "") return { registry: { name: "registry" } };
      const [, repository, size, page] = /^\/registry\/repositories\/(.+)\/digests\?per_page=(\d+)&page=(\d+)$/.exec(
        path,
      );
      const all = [...repositories.get(repository).values()];
      const rows = fake.listed(all, repository, Number(size));
      const manifests = rows.slice((page - 1) * size, page * size);
      return structuredClone({ manifests, meta: { total: fake.counted(all.length, repository) } });
    },
    async output(command, args) {
      calls.push([command, ...args]);
      if (command === "git") return `${fake.production}\trefs/heads/production\n`;
      if (command === "gh") return fake.openPullRequests;
      const [, , action, repository, digest] = args;
      const manifests = repositories.get(repository);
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
    fake.putRelease(release, release * 6 + (release > RELEASES_TO_KEEP ? 96 : 0));
  }
  return fake;
}

async function clean(fake, options = {}, dependencies = {}) {
  const record = await cleanRegistry(
    { mode: "apply", limit: MAX_MANIFESTS_PER_RUN, ...options },
    {
      output: fake.output,
      read: fake.read,
      env: { GITHUB_WORKFLOW_REF: WORKFLOW_REF },
      clock: () => fake.now,
      sleep: async (ms) => void fake.calls.push(["sleep", ms]),
      log: () => {},
      ...dependencies,
    },
  );
  expect(validateDigitalOceanRegistryCleanupRecord(record)).toEqual([]);
  return record;
}

describe("registry cleanup", () => {
  it("keeps the newest releases whole in every repository and deletes the older ones", async () => {
    const fake = fakeRegistry();
    const record = await clean(fake);
    expect(record).toMatchObject({ result: "success", errors: [], mode: "apply", productionPlace: 1, skipped: [] });
    for (const repository of REPOSITORIES) {
      for (const release of [1, RELEASES_TO_KEEP]) {
        expect(fake.names(repository, family(repository, release))).toEqual(family(repository, release));
      }
      for (const release of [RELEASES_TO_KEEP + 1, RELEASES_TO_KEEP + 2]) {
        expect(fake.names(repository, family(repository, release))).toEqual([]);
      }
    }
    expect(new Set(record.deleted)).toEqual(new Set(record.selected));
    expect(record.deleted).toHaveLength(2 * FAMILIES);
  });

  it("writes nothing to the registry in a dry run and says what a cleanup would do", async () => {
    const fake = fakeRegistry();
    fake.put(platform, "leftover", { ageHours: 24 * 100 });
    const record = await clean(fake, { mode: "dry-run" }, { env: {} });
    expect(record).toMatchObject({ result: "success", mode: "dry-run", deleted: [], skipped: [] });
    expect(record.selected).toHaveLength(1 + 2 * FAMILIES);
    const reads = new Set(fake.calls.map((call) => call.join(" ").replace(/\?per_page=\d+&page=\d+$/, "")));
    expect([...reads].sort()).toEqual(
      [
        "api ",
        ...REPOSITORIES.map((repository) => `api /registry/repositories/${repository}/digests`),
        "gh api --paginate repos/{owner}/{repo}/pulls?state=open&per_page=100 --jq .[].number",
        "git ls-remote origin refs/heads/production",
      ].sort(),
    );

    const oldest = { commit: commit(RELEASES_TO_KEEP), taggedAt: new Date(NOW - RELEASES_TO_KEEP * 6 * HOUR) };
    expect(record.repositories[0]).toEqual({
      repository: platform,
      kept: RELEASES_TO_KEEP * 2,
      deletable: 5,
      deletableAlone: 1,
      selected: 5,
      // Each of two releases has an index and an image with a layer; the leftover has itself and a layer.
      estimatedBytes: 8_000_000,
      oldestKeptRelease: { commit: oldest.commit, taggedAt: oldest.taggedAt.toISOString() },
    });
    const summary = summarize(record);
    expect(summary).toContain(`- Production's release: number 1 of ${RELEASES_TO_KEEP + 2}, newest first`);
    expect(summary).toContain(
      `| ${platform} | ${RELEASES_TO_KEEP * 2} | 5 | 1 | 5 | 0.01 | ${oldest.commit.slice(0, 10)}, ${oldest.taggedAt.toISOString()} |`,
    );
  });

  it("starts with manifests that have no tag, parent or child, then takes the oldest families whole", async () => {
    const leftovers = [digestOf(platform, "older leftover"), digestOf(admin, "newer leftover")];
    const nextFamily = family(platform, RELEASES_TO_KEEP + 2).map((name) => digestOf(platform, name));
    for (const [limit, expected] of [
      [1, leftovers.slice(0, 1)],
      // One more would split the next family.
      [3, leftovers],
      [4, [...leftovers, ...nextFamily]],
    ]) {
      const fake = fakeRegistry();
      fake.put(admin, "newer leftover", { ageHours: 24 * 65 });
      fake.put(platform, "older leftover", { ageHours: 24 * 69, tags: [""] });
      const record = await clean(fake, { limit });
      expect(record.limit).toBe(limit);
      expect(record.selected.map(({ digest }) => digest)).toEqual(expected);
      expect(fake.deletions().sort()).toEqual([...expected].sort());
    }
  });

  describe("with an image that two indexes share", () => {
    const build = () => {
      const fake = fakeRegistry({ releases: RELEASES_TO_KEEP });
      const old = { ageHours: 24 * 100, children: ["shared", "own"] };
      fake.put(admin, "first", { ...old, tags: [commit(901)] });
      fake.put(admin, "second", { ...old, tags: [commit(902)] });
      return fake;
    };
    const all = ["first", "second", "shared", "own"];

    it("deletes both indexes first, and never stops between them", async () => {
      for (const limit of [1, 2, 3]) {
        expect((await clean(build(), { limit })).selected).toEqual([]);
      }
      const fake = build();
      await clean(fake, { limit: 4 });
      const order = fake.deletions();
      const indexes = ["first", "second"].map((name) => digestOf(admin, name));
      expect(order.slice(0, 2).sort()).toEqual(indexes.sort());
      expect(fake.names(admin, all)).toEqual([]);
    });

    it("keeps everything when one of the indexes stays", async () => {
      const fake = build();
      fake.get(admin, "second").tags.push("keep-this");
      expect((await clean(fake)).selected).toEqual([]);
    });

    it("keeps the images when one of the indexes changes after the plan", async () => {
      const fake = build();
      const save = async () => void (fake.get(admin, "second").tags = [commit(902), "keep-this"]);
      const record = await clean(fake, {}, { save });
      expect(record.result).toBe("success");
      expect(fake.names(admin, all)).toEqual(["second", "shared", "own"]);
      expect(record.skipped).toHaveLength(3);
    });
  });

  it("keeps young manifests, recent previews and every manifest with a tag it does not know", async () => {
    const fake = fakeRegistry({ releases: 3 });
    const old = { ageHours: 24 * 100 };
    const preview = { tags: [`pr-12-${commit(999)}`], children: ["preview image", "preview attestation"] };
    fake.put(platform, "young", { ageHours: MINIMUM_AGE_DAYS * 24 - 1 });
    fake.put(platform, "old", { ageHours: 24 * 10 });
    fake.put(platform, "recent preview", { ...preview, ageHours: PREVIEW_DAYS * 24 - 1 });
    fake.put(admin, "old preview", { ...preview, ageHours: PREVIEW_DAYS * 24 + 1 });
    fake.put(platform, "old tree", { ...old, tags: [`tree-${commit(998)}`] });
    fake.put(platform, "unknown", { ...old, tags: ["release-1", "keep-this"], children: ["unknown image"] });
    // An image can be tagged itself. Then the index that names it stays too.
    fake.put(platform, "parent", { ...old, tags: ["release-2"], children: ["tagged image", "its sibling"] });
    fake.get(platform, "tagged image").tags = [commit(3)];
    await clean(fake);

    const kept = ["young", "recent preview", "preview image", "preview attestation", "unknown", "unknown image"];
    kept.push("parent", "tagged image", "its sibling");
    expect(fake.names(platform, [...kept, "old", "old tree"])).toEqual(kept);
    expect(fake.names(admin, ["old preview", "preview image", "preview attestation"])).toEqual([]);
  });

  it("dates a release by its newest image", async () => {
    const fake = fakeRegistry();
    const last = REPOSITORIES.at(-1);
    for (const name of family(last, 5)) fake.get(last, name).updated_at = new Date(NOW - 2400 * HOUR).toISOString();
    await clean(fake);
    expect(fake.names(last, family(last, 5))).toEqual(family(last, 5));
  });

  it("keeps what is as young as a kept release, even if no listed index names it", async () => {
    const fake = fakeRegistry();
    const oldestKept = RELEASES_TO_KEEP * 6;
    fake.put(platform, "just older", { ageHours: oldestKept + 23 });
    fake.put(platform, "much older", { ageHours: oldestKept + 25 });
    await clean(fake);
    expect(fake.names(platform, ["just older", "much older"])).toEqual(["just older"]);
  });

  it("keeps every image of an open pull request, whatever its age", async () => {
    const fake = fakeRegistry();
    const images = (number) => [`pr ${number}`, `pr ${number} image`, `pr ${number} attestation`];
    for (const number of [8, 80]) {
      const [index, ...children] = images(number);
      fake.put(admin, index, { ageHours: 24 * 100, tags: [`pr-${number}-${commit(number)}`], children });
    }
    await clean(fake);
    expect(fake.names(admin, [...images(8), ...images(80)])).toEqual(images(8));
  });

  it("decides and deletes the same digest in two repositories separately", async () => {
    const fake = fakeRegistry();
    fake.put(platform, "twin", { ageHours: 24 * 100 });
    fake.copy(platform, "twin", admin);
    const twin = digestOf(platform, "twin");
    fake.rows(admin).get(twin).tags = ["keep-this"];
    const record = await clean(fake);
    expect(record.result).toBe("success");
    expect([platform, admin].filter((repository) => fake.rows(repository).has(twin))).toEqual([admin]);
  });

  const changeRow = (repository, name, change) => (fake) => {
    const digest = digestOf(repository, name);
    fake.listed = (all, listed) =>
      listed === repository ? all.flatMap((row) => (row.digest === digest ? change(row) : [row])) : all;
  };
  const withoutBlob = (row, name) => ({
    ...row,
    blobs: row.blobs.filter(({ digest }) => digest !== digestOf(admin, name)),
  });
  const renamed = (row) => {
    const digest = digestOf(admin, "another");
    return [{ ...row, digest, blobs: [{ digest }, row.blobs[1]] }];
  };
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
      "only the Corten repositories have production's release",
      (fake) => family(platform, 1).forEach((name) => fake.remove(platform, name)),
      `Production's release has no image in ${platform}.`,
    ],
    [
      "a repository lists nothing",
      (fake) => (fake.listed = (all, repository) => (repository === admin ? [] : all)),
      `The listing of ${admin} is empty.`,
    ],
    ["a manifest is listed twice", changeRow(admin, "r9", (row) => [row, row]), "names a manifest twice"],
    [
      "a manifest has no digest",
      changeRow(admin, "r9", (row) => [{ ...row, digest: undefined }]),
      "without its digest",
    ],
    [
      "a manifest has no date",
      changeRow(admin, "r9", (row) => [{ ...row, updated_at: undefined }]),
      "without its digest",
    ],
    ["a manifest lists no blobs", changeRow(admin, "r9", (row) => [{ ...row, blobs: null }]), "without its digest"],
    [
      "a manifest names only itself",
      changeRow(admin, "r9 image", (row) => [{ ...row, blobs: row.blobs.slice(0, 1) }]),
      "without its digest",
    ],
    ["a manifest is missing", changeRow(admin, "r9", () => []), "manifests where the registry counts"],
    [
      "the registry counts more",
      (fake) => (fake.counted = (count) => count + 1),
      "manifests where the registry counts",
    ],
    ["the registry has no count", (fake) => (fake.counted = () => undefined), "where the registry counts undefined"],
    [
      "a kept index names only one of its images",
      changeRow(admin, "r100", (row) => [withoutBlob(row, "r100 image")]),
      "has an index without all its images",
    ],
    [
      "a release index names an image that is not listed",
      changeRow(platform, "r100 image", renamed),
      "has an index without all its images",
    ],
    [
      "a preview index names only one of its images",
      (fake) => {
        fake.put(admin, "preview", { ageHours: 1, tags: [`pr-7-${commit(7)}`], children: ["one", "two"] });
        changeRow(admin, "preview", (row) => [withoutBlob(row, "one")])(fake);
      },
      "has an index without all its images",
    ],
    [
      "any index names an image that is not listed",
      (fake) => {
        fake.put(admin, "other", { ageHours: 1, tags: ["keep-this"], children: ["one", "two"] });
        changeRow(admin, "one", renamed)(fake);
      },
      "has an index without all its images",
    ],
    ["GitHub lists no open pull request", (fake) => (fake.openPullRequests = "\n"), "GitHub did not list"],
    ["GitHub answers something else", (fake) => (fake.openPullRequests = "7\nnull\n"), "GitHub did not list"],
  ])("deletes nothing when %s", async (_name, change, message) => {
    const fake = fakeRegistry();
    change(fake);
    const record = await clean(fake);
    expect(record.result).toBe("failure");
    expect(record.errors[0]).toContain(message);
    expect(fake.deletions()).toEqual([]);
  });

  it("deletes nothing when GitHub cannot be read", async () => {
    const fake = fakeRegistry();
    const output = (command, args) =>
      command === "gh" ? Promise.reject(new Error("gh api failed (403).")) : fake.output(command, args);
    const record = await clean(fake, {}, { output });
    expect(record).toMatchObject({ result: "failure", errors: ["gh api failed (403)."] });
    expect(fake.deletions()).toEqual([]);
  });

  it("lists again with other pages when a listing is not whole, six times at most", async () => {
    for (const [spoiled, result] of [
      [5, "success"],
      [6, "failure"],
    ]) {
      const fake = fakeRegistry();
      const sizes = new Set();
      fake.listed = (all, repository, size) => {
        if (repository !== admin) return all;
        sizes.add(size);
        // The last manifest of the first page comes again on the second, in place of another.
        return sizes.size <= spoiled ? all.with(size, all[size - 1]) : all;
      };
      const record = await clean(fake, { mode: "dry-run" });
      expect(record.result).toBe(result);
      if (result === "failure") expect(record.errors).toEqual([`The listing of ${admin} names a manifest twice.`]);
      expect([...sizes]).toEqual([200, 193, 186, 179, 172, 165]);
      expect(fake.calls.filter(([command]) => command === "sleep")).toEqual(Array(5).fill(["sleep", 15_000]));
    }
  });

  it("stops at the first failed deletion, so an index that stays keeps its images", async () => {
    const fake = fakeRegistry();
    const last = family(admin, RELEASES_TO_KEEP + 2);
    const refused = digestOf(admin, last[0]);
    fake.onDelete = (digest) => {
      if (digest === refused) throw new Error("doctl registry repository delete-manifest failed (500).");
    };
    const record = await clean(fake);
    expect(record).toMatchObject({
      result: "failure",
      errors: ["doctl registry repository delete-manifest failed (500)."],
    });
    expect(record.deleted.every(({ repository }) => repository === platform)).toBe(true);
    expect(fake.deletions().at(-1)).toBe(refused);
    expect(fake.names(admin, last)).toEqual(last);
  });

  describe("while it deletes", () => {
    // Two platform chunks, the newest of the old releases in the second one.
    const many = () => fakeRegistry({ releases: RELEASES_TO_KEEP + 30 });
    const total = 30 * FAMILIES;
    const newestOld = family(platform, RELEASES_TO_KEEP + 1);
    const afterFirst = (fake, change) => {
      fake.onDelete = () => {
        fake.onDelete = () => {};
        change();
      };
    };
    const longestRun = (calls) =>
      Math.max(
        ...calls
          .map(([, path, , action]) => (action === "delete-manifest" ? "d" : /&page=1$/.test(path) ? "|" : ""))
          .join("")
          .split("|")
          .map((run) => run.length),
      );

    it("leaves a manifest that was tagged after the plan", async () => {
      const fake = fakeRegistry();
      const old = family(platform, RELEASES_TO_KEEP + 2);
      let saves = 0;
      const save = async () => {
        saves += 1;
        if (saves === 1) fake.get(platform, old[0]).tags.push("operator-pin");
      };
      const record = await clean(fake, {}, { save });
      expect(record.result).toBe("success");
      expect(fake.names(platform, old)).toEqual(old);
      expect(record.skipped.map(({ digest }) => digest)).toEqual(old.map((name) => digestOf(platform, name)));
    });

    it.each([
      ["gained a tag", (fake) => fake.get(platform, newestOld[0]).tags.push("keep-this"), newestOld],
      [
        "was pushed again",
        (fake) => (fake.get(platform, newestOld[0]).updated_at = new Date(NOW).toISOString()),
        newestOld,
      ],
      [
        "gained a parent",
        (fake) => {
          fake.put(platform, "new index", { ageHours: 0, tags: ["keep-this"] });
          fake.get(platform, "new index").blobs[1] = { digest: digestOf(platform, newestOld[1]) };
        },
        newestOld.slice(1),
      ],
      ["is gone already", (fake) => newestOld.forEach((name) => fake.remove(platform, name)), []],
    ])("leaves a manifest of a later chunk that %s, and adds nothing", async (_name, change, left) => {
      const fake = many();
      afterFirst(fake, () => {
        change(fake);
        fake.putRelease(9999, 0);
      });
      const record = await clean(fake);
      expect(record).toMatchObject({ result: "success", errors: [] });
      expect(record.selected).toHaveLength(total);
      expect(record.deleted.length + record.skipped.length).toBe(total);
      expect(fake.names(platform, newestOld)).toEqual(left);
      expect(fake.names(admin, family(admin, RELEASES_TO_KEEP))).toEqual(family(admin, RELEASES_TO_KEEP));
    });

    it("lists again after each chunk, and sooner when deleting is slow", async () => {
      const fast = many();
      await clean(fast);
      expect(longestRun(fast.calls)).toBe(CHUNK);

      const slow = many();
      slow.onDelete = () => (slow.now += 30_000);
      await clean(slow);
      expect(longestRun(slow.calls)).toBe(4);
    });

    it.each([
      ["between two chunks", many, platform, CHUNK],
      ["after the last chunk", fakeRegistry, REPOSITORIES.at(-1)],
    ])("fails when a manifest that had to stay is gone %s", async (_name, build, repository, deleted) => {
      const fake = build();
      fake.put(platform, "new", { ageHours: 1 });
      // The other repositories keep the same digest.
      for (const other of REPOSITORIES.slice(1)) fake.copy(platform, "new", other);
      fake.onDelete = (digest) => {
        if (fake.rows(repository).has(digest)) fake.rows(repository).delete(digestOf(platform, "new"));
      };
      const record = await clean(fake);
      expect(record.errors).toEqual([`${repository} no longer lists 1 manifest(s) that had to stay.`]);
      expect(record.deleted).toHaveLength(deleted ?? record.selected.length);
    });
  });

  it("deletes only in its workflow on main", async () => {
    for (const GITHUB_WORKFLOW_REF of [
      undefined,
      WORKFLOW_REF.replace("main", "other"),
      WORKFLOW_REF.replace("registry-cleanup", "production"),
    ]) {
      const fake = fakeRegistry();
      const record = await clean(fake, {}, { env: { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW_REF } });
      expect(record).toMatchObject({ result: "failure", deleted: [] });
      expect(record.errors[0]).toContain("deletes only in its GitHub workflow on main");
      expect(fake.calls).toEqual([]);
    }
  });

  it("refuses a missing mode and a limit that is not one or is too high, however it is called", async () => {
    const fake = fakeRegistry();
    for (const mode of [undefined, "", "delete", true]) {
      await expect(clean(fake, { mode })).rejects.toThrow("The mode must be");
    }
    for (const limit of [undefined, 0, -1, 1.5, "20", Number.NaN, Infinity, MAX_MANIFESTS_PER_RUN + 1]) {
      await expect(clean(fake, { limit })).rejects.toThrow("The limit must be");
    }
    expect(fake.calls).toEqual([]);
  });

  it("reads exact arguments, and a limit can only be lowered", () => {
    expect(parseArguments(["--dry-run=true", "--limit="])).toEqual({ mode: "dry-run", limit: MAX_MANIFESTS_PER_RUN });
    expect(parseArguments(["--dry-run=false", "--limit=20", "--out=a.json"])).toEqual({
      mode: "apply",
      limit: 20,
      out: "a.json",
    });
    for (const limit of ["0", "-1", "1.5", "many", String(MAX_MANIFESTS_PER_RUN + 1), "Infinity"]) {
      expect(() => parseArguments(["--dry-run=false", `--limit=${limit}`])).toThrow("The limit must be");
    }
    for (const mode of [[], ["--dry-run="], ["--dry-run=TRUE"]]) {
      expect(() => parseArguments(mode)).toThrow("The mode must be");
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

  it("reads the registry with its token, and names only the status of a failure", async () => {
    vi.stubEnv("DIGITALOCEAN_ACCESS_TOKEN", "the-token");
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ registry: {} }));
    try {
      expect(await readRegistry("/x?page=1")).toEqual({ registry: {} });
      const [url, { headers }] = request.mock.calls[0];
      expect([url, headers]).toEqual([
        "https://api.digitalocean.com/v2/registry/x?page=1",
        { authorization: "Bearer the-token" },
      ]);
      request.mockResolvedValueOnce(new Response("the-token", { status: 429 }));
      await expect(readRegistry("")).rejects.toThrow(/^The registry's API answered 429\.$/);
    } finally {
      request.mockRestore();
      vi.unstubAllEnvs();
    }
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
