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
  PRODUCTION_WITHIN,
  RELEASES_TO_KEEP,
  REPOSITORIES,
  cleanRegistry,
  parseArguments,
  commandOutput,
  readManifests,
  readRegistry,
  summarize,
  validateDigitalOceanRegistryCleanupRecord,
} from "./digitalocean-registry-cleanup.mjs";
import {
  ACTIVE_GC_NOT_FOUND_PHRASE,
  assertRegistryWritable,
  listGarbageCollections,
  parseGarbageCollectionRecord,
  parseStartedGarbageCollection,
  waitForRegistryGarbageCollection,
} from "./digitalocean-registry-gc-gate.mjs";

const NOW = Date.parse("2027-01-02T12:00:00.000Z");
const HOUR = 3_600_000;
const WORKFLOW_REF = "chase-sets/chase-sets/.github/workflows/platform-registry-cleanup.yml@refs/heads/main";
const [platform, admin] = REPOSITORIES;
const commit = (release) => release.toString(16).padStart(40, "0");
const IMAGE = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";

/** What was pushed, by digest, and the digest of each name's last push. */
const contents = new Map();
const pushed = new Map();
function push(repository, name, children = []) {
  const manifests = children.map((digest) => ({ mediaType: IMAGE, digest }));
  const text = JSON.stringify({
    name: `${repository} ${name}`,
    ...(children.length > 0 ? { mediaType: INDEX, manifests } : { mediaType: IMAGE, config: {} }),
  });
  const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  contents.set(digest, text);
  pushed.set(`${repository} ${name}`, digest);
  return digest;
}
const digestOf = (repository, name) => pushed.get(`${repository} ${name}`);

/** What one release leaves in a repository: an index and its images. */
const family = (repository, release) =>
  ["", " image", ...(repository === platform ? [] : [" attestation"])].map((part) => `r${release}${part}`);
const FAMILIES = REPOSITORIES.flatMap((repository) => family(repository, 1)).length;

/** How old a release is: one an hour, number 1 the newest, and four days between the last one to keep and the older ones. */
const ageOf = (release) => release + (release > RELEASES_TO_KEEP ? 96 : 0);
const MINIMUM_HOURS = MINIMUM_AGE_DAYS * 24;

/**
 * A registry with these releases. As in the real one, the platform's commit tag is on the image and the other
 * repositories' on the index. It refuses to delete an image that an index still names.
 */
function fakeRegistry({ releases = RELEASES_TO_KEEP + 2, age = ageOf } = {}) {
  const repositories = new Map(REPOSITORIES.map((name) => [name, new Map()]));
  const calls = [];
  const fake = {
    production: commit(1),
    now: NOW,
    calls,
    // What the commands answer can be changed, and a deletion can be refused or watched.
    listed: (manifests) => manifests,
    counted: (count) => count,
    onDelete: () => {},
    onRead: (text) => text,
    deletions: () => calls.filter(([, , , action]) => action === "delete-manifest").map(([, , , , , digest]) => digest),
    get: (repository, name) => repositories.get(repository).get(digestOf(repository, name)),
    put(repository, name, { ageHours, tags, children = [] }) {
      const parts = children.map((child) => fake.put(repository, child, { ageHours }));
      const digest = push(repository, name, parts);
      const own = parts.length > 0 ? parts : [push(repository, `${name} layer`)];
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
      const [, repository, size, page] = /^\/chase-sets\/repositories\/(.+)\/digests\?per_page=(\d+)&page=(\d+)$/.exec(
        path,
      );
      const all = [...repositories.get(repository).values()];
      const rows = fake.listed(all, repository, Number(size));
      const manifests = rows.slice((page - 1) * size, page * size);
      return structuredClone({ manifests, meta: { total: fake.counted(all.length, repository, Number(page)) } });
    },
    async readManifests(repository, digests) {
      calls.push(["registry", repository, digests.length]);
      return digests.map((digest) => fake.onRead(contents.get(digest), digest));
    },
    async output(command, args) {
      calls.push([command, ...args]);
      if (command === "git") return `${fake.production}\trefs/heads/production\n`;
      const [, , action, repository, digest] = args;
      const manifests = repositories.get(repository);
      if (action !== "delete-manifest" || !args.includes("--registry=chase-sets"))
        throw new Error(`Unexpected command: ${args.join(" ")}`);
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
    fake.putRelease(release, age(release));
  }
  return fake;
}

async function clean(fake, options = {}, dependencies = {}) {
  const record = await cleanRegistry(
    { mode: "apply", limit: MAX_MANIFESTS_PER_RUN, ...options },
    {
      output: fake.output,
      read: fake.read,
      readManifests: fake.readManifests,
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
    const withoutNumbers = (call) => call.join(" ").replace(/(?:\?per_page=\d+&page=| )\d+$/, "");
    expect([...new Set(fake.calls.map(withoutNumbers))].sort()).toEqual(
      [
        ...REPOSITORIES.map((repository) => `registry ${repository}`),
        ...REPOSITORIES.map((repository) => `api /chase-sets/repositories/${repository}/digests`),
        "git ls-remote origin refs/heads/production",
      ].sort(),
    );

    const oldest = { commit: commit(RELEASES_TO_KEEP), taggedAt: new Date(NOW - RELEASES_TO_KEEP * HOUR) };
    expect(record.repositories[0]).toEqual({
      repository: platform,
      kept: RELEASES_TO_KEEP * 2,
      deletable: 5,
      selected: 5,
      // Each of two releases has an index and an image with a layer; the leftover has itself and a layer.
      estimatedBytes: 8_000_000,
      oldestKeptRelease: { commit: oldest.commit, taggedAt: oldest.taggedAt.toISOString() },
    });
    const summary = summarize(record);
    expect(summary).toContain(`- Production's release: number 1 of ${RELEASES_TO_KEEP + 2}, newest first`);
    expect(summary).toContain(
      `| ${platform} | ${RELEASES_TO_KEEP * 2} | 5 | 5 | 0.01 | ${oldest.commit.slice(0, 10)}, ${oldest.taggedAt.toISOString()} |`,
    );
  });

  it("starts with manifests that have no tag, parent or child, then takes the oldest families whole", async () => {
    for (const [limit, count] of [
      [1, 1],
      // One more would split the next family.
      [3, 2],
      [4, 4],
    ]) {
      const fake = fakeRegistry();
      fake.put(admin, "newer leftover", { ageHours: MINIMUM_HOURS + 1 });
      fake.put(platform, "older leftover", { ageHours: 24 * 69, tags: [""] });
      const expected = [
        digestOf(platform, "older leftover"),
        digestOf(admin, "newer leftover"),
        ...family(platform, RELEASES_TO_KEEP + 2).map((name) => digestOf(platform, name)),
      ].slice(0, count);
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

  it("keeps what is younger than the minimum age, and every manifest with a tag it does not know", async () => {
    // So few releases that none is too old by its number.
    const fake = fakeRegistry({ releases: 3 });
    const old = { ageHours: MINIMUM_HOURS + 1 };
    const young = { ageHours: MINIMUM_HOURS - 1 };
    const preview = { tags: [`pr-12-${commit(999)}`], children: ["preview image", "preview attestation"] };
    fake.put(platform, "young", young);
    fake.put(platform, "just old enough to stay", { ageHours: MINIMUM_HOURS });
    fake.put(platform, "old", old);
    fake.put(platform, "young preview", { ...preview, ...young });
    fake.put(admin, "old preview", { ...preview, ...old });
    fake.put(platform, "old tree", { ...old, tags: [`tree-${commit(998)}`] });
    fake.put(platform, "unknown", { ...old, tags: ["release-1", "keep-this"], children: ["unknown image"] });
    // An image can be tagged itself. Then the index that names it stays too.
    fake.put(platform, "parent", { ...old, tags: ["release-2"], children: ["tagged image", "its sibling"] });
    fake.get(platform, "tagged image").tags = [commit(3)];
    await clean(fake);

    const kept = [
      "young",
      "just old enough to stay",
      "young preview",
      "preview image",
      "preview attestation",
      "unknown",
      "unknown image",
    ];
    kept.push("parent", "tagged image", "its sibling");
    expect(fake.names(platform, [...kept, "old", "old tree"])).toEqual(kept);
    expect(fake.names(admin, ["old preview", "preview image", "preview attestation"])).toEqual([]);
  });

  it("keeps a release that staging may still run, although many newer ones were built", async () => {
    const fake = fakeRegistry({ releases: RELEASES_TO_KEEP + 60, age: (release) => release });
    expect((await clean(fake)).selected).toEqual([]);
  });

  describe("with an image that the listing does not show as part of its index", () => {
    const hide = (fake, index, ...images) => {
      const hidden = images.map((image) => digestOf(admin, image));
      const row = fake.get(admin, index);
      row.blobs = row.blobs.filter(({ digest }) => !hidden.includes(digest));
    };
    const age = (fake, name, days) =>
      (fake.get(admin, name).updated_at = new Date(NOW - days * 24 * HOUR).toISOString());

    it("keeps the image of a new index that reused an older one", async () => {
      const fake = fakeRegistry({ releases: 3 });
      const [index, ...images] = family(admin, 1);
      images.forEach((image) => age(fake, image, 15));
      hide(fake, index, images[0]);
      expect(await clean(fake)).toMatchObject({ errors: [], selected: [] });
      // Without any of its images the index looks like an image itself.
      hide(fake, index, ...images);
      expect(await clean(fake)).toMatchObject({ errors: [], selected: [] });
    });

    it("keeps the image of a release that is old but still one of the newest, when releases are rare", async () => {
      const fake = fakeRegistry({ releases: PRODUCTION_WITHIN, age: (release) => release * 6 });
      fake.production = commit(PRODUCTION_WITHIN);
      const [index, image] = family(admin, PRODUCTION_WITHIN);
      age(fake, image, 50 + 35 / 24);
      hide(fake, index, image);
      expect(await clean(fake)).toMatchObject({ errors: [], selected: [], productionPlace: PRODUCTION_WITHIN });
    });

    it("also keeps the older index that has the same image, with everything in it", async () => {
      const fake = fakeRegistry({ releases: 3 });
      fake.put(admin, "old", { ageHours: 24 * 30, tags: [`tree-${commit(998)}`], children: ["shared", "other"] });
      hide(fake, "old", "other");
      fake.put(admin, "new", { ageHours: 1, tags: [`tree-${commit(997)}`], children: ["shared"] });
      age(fake, "shared", 30);
      hide(fake, "new", "shared");
      expect(await clean(fake)).toMatchObject({ errors: [], selected: [] });
    });
  });

  it("reads each manifest that stays from the registry once, a few at a time, and tries again when that fails", async () => {
    const fake = fakeRegistry();
    let failures = 5;
    fake.onRead = (text) => {
      if ((failures -= 1) >= 0) throw new Error("The registry answered 500.");
      return text;
    };
    expect(await clean(fake, { mode: "dry-run" })).toMatchObject({ result: "success" });
    const reads = fake.calls.filter(([command, repository]) => command === "registry" && repository === admin);
    expect(Math.max(...reads.map(([, , count]) => count))).toBe(20);
    expect(reads.reduce((sum, [, , count]) => sum + count, 0)).toBe(RELEASES_TO_KEEP * family(admin, 1).length);
    expect(fake.calls.filter(([command]) => command === "sleep")).toEqual(Array(5).fill(["sleep", 15_000]));
  });

  const rawOf = (repository, name, change) => (fake) => {
    fake.onRead = (text, digest) => (digest === digestOf(repository, name) ? change(text) : text);
  };
  /** An index that stays, pushed with this content. */
  const pushIndex = (content) => (fake) => {
    fake.put(admin, "index", { ageHours: 1 });
    const text = JSON.stringify({ mediaType: INDEX, ...content });
    const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    contents.set(digest, text);
    fake.rows(admin).set(digest, { ...fake.get(admin, "index"), digest, blobs: [] });
  };
  /** An index that stays and names an older one, whose own image the listing does not show. */
  const pushNested =
    (content, mediaType = INDEX) =>
    (fake) => {
      fake.put(admin, "inner", { ageHours: 24 * 30, children: ["leaf"] });
      fake.get(admin, "inner").blobs.pop();
      pushIndex({ manifests: [{ mediaType, digest: digestOf(admin, "inner") }], ...content })(fake);
    };
  const oneImage = { manifests: [{ mediaType: IMAGE, digest: "sha256:0" }] };
  const notAnIndex = "is no image and no index of images";
  it.each([
    [
      "cannot be read",
      rawOf(admin, "r9", () => {
        throw new Error("The registry answered 404.");
      }),
      "The registry answered 404.",
    ],
    ["is read only in part", rawOf(admin, "r9", (text) => text.slice(0, -1)), notAnIndex],
    ["is another manifest", rawOf(admin, "r9", () => contents.get(digestOf(admin, "r8"))), notAnIndex],
    ["names nothing", pushIndex({ manifests: [] }), notAnIndex],
    ["names nothing but has a config", pushIndex({ manifests: [], config: {} }), notAnIndex],
    ["has no list of images", pushIndex({ config: {} }), notAnIndex],
    ["names another index", pushNested({}), notAnIndex],
    ["names another index and has a config", pushNested({ config: {} }), notAnIndex],
    ["names another index and says it is an image", pushNested({ mediaType: IMAGE, config: {} }), notAnIndex],
    ["names another index and calls it an image", pushNested({}, IMAGE), `${admin} has an index inside another one`],
    ["names an image that is not one", rawOf(admin, "r9 image", () => "{}"), notAnIndex],
    ["is also an image", pushIndex({ ...oneImage, config: {} }), notAnIndex],
    ["does not say what it is", pushIndex({ ...oneImage, mediaType: undefined }), notAnIndex],
    [
      "names an image that the listing lacks",
      pushIndex(oneImage),
      `${admin} does not list sha256:0, which an index that stays names.`,
    ],
  ])("deletes nothing when an index that stays %s", async (_name, change, message) => {
    const fake = fakeRegistry();
    change(fake);
    const record = await clean(fake);
    expect(record.errors[0]).toContain(message);
    expect(fake.deletions()).toEqual([]);
  });

  it("dates a release by its newest image", async () => {
    const fake = fakeRegistry();
    const last = REPOSITORIES.at(-1);
    for (const name of family(last, 5)) fake.get(last, name).updated_at = new Date(NOW - 2400 * HOUR).toISOString();
    await clean(fake);
    expect(fake.names(last, family(last, 5))).toEqual(family(last, 5));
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
      "a manifest's digest is in a list",
      changeRow(admin, "r9", (row) => [{ ...row, digest: [row.digest] }]),
      "without its digest",
    ],
    ...[
      undefined,
      0,
      "0",
      ["2026-01-01T00:00:00Z"],
      "2026-01-01",
      "2026-01-01T00:00:00",
      "2026-01-01T00:00:00+00:00",
      "2026-02-31T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "0001-01-01T00:00:00Z",
      "1970-01-01T00:00:00Z",
      new Date(NOW + 1000).toISOString(),
    ].map((updated_at) => [
      `a manifest has the date ${JSON.stringify(updated_at)}`,
      changeRow(admin, "r9", (row) => [{ ...row, updated_at }]),
      "without a real date",
    ]),
    ["a manifest lists no blobs", changeRow(admin, "r9", (row) => [{ ...row, blobs: null }]), "without its digest"],
    ["a manifest is missing", changeRow(admin, "r9", () => []), "manifests where the registry counts"],
    [
      "the registry counts more",
      (fake) => (fake.counted = (count) => count + 1),
      "manifests where the registry counts",
    ],
    ["the registry has no count", (fake) => (fake.counted = () => undefined), "a page without the registry's count"],
    [
      "only the first page lacks the count",
      (fake) => (fake.counted = (count, _name, page) => (page > 1 ? count : undefined)),
      "a page without the registry's count",
    ],
    [
      "the count changes between two pages",
      (fake) => {
        // The last page agrees with what was listed, and a manifest is missing all the same.
        for (const repository of REPOSITORIES) fake.put(repository, "missing", { ageHours: 1 });
        fake.listed = (all) => all.slice(0, -1);
        fake.counted = (count, _name, page) => count - (page > 1);
      },
      "changed while it was read",
    ],
  ])("deletes nothing when %s", async (_name, change, message) => {
    const fake = fakeRegistry();
    change(fake);
    const record = await clean(fake);
    expect(record.result).toBe("failure");
    expect(record.errors[0]).toContain(message);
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
      `another/${WORKFLOW_REF}`,
      WORKFLOW_REF.replace("chase-sets/", "another/"),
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

  it("reads manifests from the registry itself, with a token for that repository only", async () => {
    vi.stubEnv("DIGITALOCEAN_ACCESS_TOKEN", "the-token");
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ token: "short-lived" }));
    request.mockImplementation(async (url) => new Response(`manifest ${url.at(-1)}`));
    try {
      expect(await readManifests(admin, ["sha256:1", "sha256:2"])).toEqual(["manifest 1", "manifest 2"]);
      const registry = `https://registry.digitalocean.com/v2/chase-sets/${admin}/manifests/sha256:`;
      const accept = expect.stringContaining(`${INDEX}, `);
      expect(request.mock.calls.map(([url, { headers }]) => [url, headers])).toEqual([
        [
          `https://api.digitalocean.com/v2/registry/auth?service=registry.digitalocean.com&scope=repository:chase-sets/${admin}:pull`,
          { authorization: `Basic ${Buffer.from("the-token:the-token").toString("base64")}` },
        ],
        [`${registry}1`, { authorization: "Bearer short-lived", accept }],
        [`${registry}2`, { authorization: "Bearer short-lived", accept }],
      ]);
      request.mockResolvedValueOnce(new Response("the-token", { status: 401 }));
      await expect(readManifests(admin, ["sha256:1"])).rejects.toThrow(/^The registry's login answered 401\.$/);
      request.mockResolvedValueOnce(Response.json({ token: "short-lived" }));
      request.mockResolvedValueOnce(new Response("the-token", { status: 404 }));
      await expect(readManifests(admin, ["sha256:1"])).rejects.toThrow(/^The registry answered 404\.$/);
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
  const automatedDetail =
    'GET https://api.digitalocean.com/v2/registry/chase-sets/garbage-collection: 412 (request "test-request") manual garbage collection is not available while automated garbage collection is enabled for this registry';
  const providerError = (detail) => JSON.stringify({ errors: [{ detail }] });
  const failedCommand = (fields) => Object.assign(new Error("doctl failed"), { code: 1, ...fields });

  it.each(["stdout", "stderr"])("allows writes on the exact automated GC error in %s", async (stream) => {
    const commandOutput = vi.fn().mockRejectedValue(failedCommand({ [stream]: providerError(automatedDetail) }));
    await expect(assertRegistryWritable("chase-sets", { commandOutput })).resolves.toEqual({
      schemaVersion: "digitalocean-registry-gc-gate/v1",
      repository: "chase-sets",
      result: "writable",
      reason: "automated-garbage-collection",
      active: false,
      rootCauseCode: "",
    });
    expect(commandOutput).toHaveBeenCalledExactlyOnceWith("doctl", [
      "registry",
      "garbage-collection",
      "get-active",
      "chase-sets",
      "--output",
      "json",
    ]);
  });

  it.each([
    ["another 412", { stderr: providerError(automatedDetail.replace(/manual garbage.*/, "precondition failed")) }],
    ["another status", { stderr: providerError(automatedDetail.replace(": 412 ", ": 403 ")) }],
    ["another registry", { stderr: providerError(automatedDetail.replace("/chase-sets/", "/another-registry/")) }],
    ["extra text", { stderr: providerError(`${automatedDetail}; unrelated failure`) }],
    ["no JSON envelope", { stderr: automatedDetail }],
    ["malformed JSON", { stderr: providerError(automatedDetail).slice(0, -1) }],
    ["another simultaneous error", { stderr: providerError(automatedDetail), stdout: "401 unauthorized" }],
    ["signal termination", { stderr: providerError(automatedDetail), code: null, signal: "SIGTERM", killed: true }],
  ])("refuses writes for %s", async (_name, fields) => {
    const commandOutput = vi.fn().mockRejectedValue(failedCommand(fields));
    await expect(assertRegistryWritable("chase-sets", { commandOutput })).resolves.toMatchObject({
      result: "refused",
      reason: "provider-error",
      active: false,
    });
  });

  it("does not infer that a manual collection succeeded when automated GC is enabled", async () => {
    const uuid = "c5cf2bde-b606-4663-b6ec-7320b0f8b262";
    const commandOutput = vi
      .fn()
      .mockRejectedValueOnce(failedCommand({ stderr: providerError(automatedDetail) }))
      .mockResolvedValue(JSON.stringify([{ uuid, status: "succeeded" }]));
    await expect(
      waitForRegistryGarbageCollection({ registry: "chase-sets", uuid }, { commandOutput }),
    ).resolves.toMatchObject({ uuid, result: "refused", reason: "automated-garbage-collection", active: false });
    expect(commandOutput).toHaveBeenCalledTimes(1);
  });

  it("reads an empty list as history with no entries, not proof of a finished collection", async () => {
    const uuid = "c5cf2bde-b606-4663-b6ec-7320b0f8b262";
    const commandOutput = vi
      .fn()
      .mockRejectedValueOnce(failedCommand({ stderr: `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}` }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("");
    await expect(
      waitForRegistryGarbageCollection({ registry: "chase-sets", uuid }, { commandOutput }),
    ).resolves.toMatchObject({ result: "refused", reason: "missing-garbage-collection" });
    await expect(listGarbageCollections("chase-sets", { commandOutput })).resolves.toMatchObject({
      kind: "error",
      reason: "malformed",
    });
  });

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
