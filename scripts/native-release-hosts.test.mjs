import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  artifactName,
  compileHost,
  compileJobName,
  findArtifact,
  githubApi,
  HOSTS,
  hostRecipe,
  inputDigest,
  missingHosts,
  report,
  reuseHosts,
  unpackArtifact,
  untilGroupLeft,
  WAIT_LIMIT_MS,
  WORKFLOW,
} from "./native-release-hosts.mjs";

const dockerfile = readFileSync("Dockerfile", "utf8").replaceAll("\r\n", "\n");
const repository = "chase-sets/chase-sets";
const commit = "a".repeat(40);
const producer = "b".repeat(40);
const mainHead = "e".repeat(40);
const digest = "d".repeat(64);
const buildId = `src-${"1".repeat(40)}`;
const linux = process.platform === "linux";
const unzipInstalled = spawnSync("unzip", ["-v"]).status === 0;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "native-release-hosts-test-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (file, content) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};

/** An edit to the Dockerfile that must really change it. */
const edited = (from, to) => {
  expect(dockerfile).toContain(from);
  return dockerfile.replace(from, to);
};

/** An archive of `files` as GitHub returns an artifact, without compression. */
function zip(files) {
  const locals = [];
  const entries = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), fields, Buffer.from(name), data]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    entries.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), fields, rest, Buffer.from(name)]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4);
  end.writeUInt16LE(entries.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, directory, Buffer.from("PK\x05\x06"), end]);
}

describe("the Dockerfile's recipe for a host", () => {
  it.each([
    ["category-host", "", ["out/discovery-projections", "out/discovery-projections.build"]],
    ["api-host", "deployables/platform-api/native", ["out/chase-sets-platform-api"]],
  ])("covers every stage %s is built from and no other", (host, crate, files) => {
    const recipe = hostRecipe(dockerfile, host);
    expect(recipe).toMatchObject({ crate, files });
    expect(recipe.text.match(/^FROM .+$/gm).map((line) => line.split(" AS ")[1])).toEqual([
      "rust-toolchain",
      `${host}-sources`,
      host,
    ]);
    expect(recipe.text).toContain("# syntax=");
  });

  const hostCopy = "COPY --from=api-host-sources /out/ /src/\n";
  const runtimeCopy =
    "COPY --link --from=api-host /out/chase-sets-platform-api /usr/local/bin/chase-sets-platform-api\n";
  const base = /^FROM (\S+) AS rust-toolchain$/m.exec(dockerfile)[1];
  it.each([
    ["the frontend is not pinned", /@sha256:[0-9a-f]+\n/, "\n", /frontend is not pinned/],
    ["a base image is not pinned", `${base} AS rust-toolchain`, "node:24 AS rust-toolchain", /node:24 is not pinned/],
    [
      "the host is gone",
      "FROM rust-toolchain AS api-host\n",
      "FROM rust-toolchain AS other\n",
      /no single api-host stage/,
    ],
    ["the host copies from the context", hostCopy, `${hostCopy}COPY contracts /src/contracts\n`, /does not cover/],
    ["the host adds a file", hostCopy, `${hostCopy}ADD https://example.com/x /src/x\n`, /does not cover/],
    [
      "the host mounts the context",
      hostCopy,
      `${hostCopy}RUN --mount=type=bind,target=/c \\\n  cp /c/x /src\n`,
      /does not cover/,
    ],
    ...[
      "--mount=target=/c",
      "--mount=source=contracts,target=/c",
      "--mount=type=BIND,source=contracts,target=/c",
      '--mount="type"=bind,source=contracts,target=/c',
      '--m"oun"t=target=/c',
      "--mount=type=cache,from=manifests,target=/c",
      "--mount=type=cache,target=/c --mount=target=/d",
      "--network=none --mount=target=/c",
      "--security=insecure",
    ].map((flags) => [`the host runs with ${flags}`, hostCopy, `${hostCopy}RUN ${flags} true\n`, /does not cover/]),
    ["the host reads a secret", hostCopy, `${hostCopy}RUN --mount=type=secret,id=x true\n`, /does not cover/],
    [
      "the host copies from another image",
      hostCopy,
      `${hostCopy}COPY --from=busybox:1 /bin/sh /x\n`,
      /no single busybox:1 stage/,
    ],
    [
      "the projection does more",
      "/context /out deployables/platform-api/native\n",
      "/context /out deployables/platform-api/native && cp -r /context/bounded-contexts /out\n",
      /does not cover/,
    ],
    ["the projection is missing", hostCopy, "", /does not project/],
    [
      "the image needs more than /out",
      runtimeCopy,
      `${runtimeCopy}COPY --from=api-host /etc/ssl /etc/ssl\n`,
      /more than its files/,
    ],
    [
      "the image mounts the host",
      runtimeCopy,
      `${runtimeCopy}RUN --mount=type=bind,from=api-host,target=/x true\n`,
      /more than its files/,
    ],
    [
      "another stage builds on the host",
      "FROM scratch AS native-hosts\n",
      "FROM api-host AS native-hosts\n",
      /is based on api-host/,
    ],
  ])("is refused when %s", (_name, from, to, message) => {
    const changed = dockerfile.replace(from, to);
    expect(changed).not.toBe(dockerfile);
    expect(() => hostRecipe(changed, "api-host")).toThrow(message);
  });
});

describe("the digest of a host's inputs", () => {
  const project = async (from, out) => cpSync(join(from, "sources"), out, { recursive: true });
  const options = { project, platform: "linux/x64" };
  const digestOf = async (host = "category-host", overrides = {}) =>
    (await inputDigest(root, host, { ...options, ...overrides })).digest;
  beforeEach(() => {
    write("Dockerfile", dockerfile);
    write(".dockerignore", "target\n");
    write("sources/deployables/platform-worker/native/src/main.rs", "fn main() {}\n");
    write("README.md", "one\n");
  });

  it.each([
    ["a source file", () => write("sources/deployables/platform-worker/native/src/main.rs", "fn main() { }\n")],
    ["a new source file", () => write("sources/deployables/platform-worker/native/query.sql", "")],
    [
      "a source file's name",
      () => {
        rmSync(join(root, "sources"), { recursive: true });
        write("sources/deployables/platform-worker/native/src/lib.rs", "fn main() {}\n");
      },
    ],
    ["the toolchain", () => write("Dockerfile", edited("--default-toolchain 1.93.1", "--default-toolchain 1.93.2"))],
    ["the base image", () => write("Dockerfile", dockerfile.replaceAll("@sha256:d", "@sha256:e"))],
    ["the frontend", () => write("Dockerfile", dockerfile.replace("dockerfile:1@sha256:4", "dockerfile:1@sha256:5"))],
    ["the compiler flags", () => write("Dockerfile", edited("--features discovery-projections", "--features x"))],
    ["a default build argument", () => write("Dockerfile", edited('LEVEL=""', 'LEVEL="0"'))],
    [".dockerignore", () => write(".dockerignore", "target\n*.sql\n")],
  ])("changes with %s", async (_name, change) => {
    const before = await digestOf();
    expect(readFileSync(join(root, "Dockerfile"), "utf8")).toBe(dockerfile);
    change();
    expect(await digestOf()).not.toBe(before);
  });

  it("changes with the host and the platform", async () => {
    const all = [
      await digestOf(),
      await digestOf("api-host"),
      await digestOf("category-host", { platform: "linux/arm64" }),
    ];
    expect(new Set(all).size).toBe(3);
  });

  it.runIf(linux)("changes when a source file becomes executable", async () => {
    const before = await digestOf();
    chmodSync(join(root, "sources/deployables/platform-worker/native/src/main.rs"), 0o755);
    expect(await digestOf()).not.toBe(before);
  });

  it.each([
    ["a file outside the host's sources", () => write("README.md", "two\n")],
    ["a stage it is not built from", () => write("Dockerfile", edited("ENV NODE_ENV=production", "ENV NODE_ENV=test"))],
    ["the other host's stage", () => write("Dockerfile", edited("--bin chase-sets-platform-api", "--bin other"))],
    ["nothing", () => {}],
  ])("stays the same with %s", async (_name, change) => {
    const before = await digestOf();
    change();
    expect(await digestOf()).toBe(before);
  });

  it("projects with the checkout's own script, which sees no token", async () => {
    write(
      "scripts/native-host-sources.mjs",
      `import { writeFileSync } from "node:fs";
       const [context, out, crate] = process.argv.slice(2);
       writeFileSync(out + "/seen", JSON.stringify([context, crate, Object.keys(process.env).filter((name) => /TOKEN/.test(name))]));`,
    );
    let seen;
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "synthetic";
    try {
      const real = (await inputDigest(root, "api-host", { platform: "linux/x64" })).digest;
      seen = await digestOf("api-host", {
        project: async (_root, out, crate) => writeFileSync(join(out, "seen"), JSON.stringify([root, crate, []])),
      });
      expect(real).toBe(seen);
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
    }
  });
});

const group = `gh-readonly-queue/main/pr-1-${"c".repeat(40)}`;
/** Makes the good run one of a merge group; `main` says how main compares with its commit. */
const inGroup = (main) => (answers) => {
  Object.assign(answers.run, { event: "merge_group", head_branch: group });
  answers.main = main;
};
const merged = { status: "ahead", merge_base_commit: { sha: producer } };
const left = { status: "diverged", merge_base_commit: { sha: "c".repeat(40) } };

/** GitHub's answers about one good artifact; `change` edits them. */
function github(change = () => {}, archive = Buffer.alloc(0)) {
  const answers = {
    artifacts: [
      {
        id: 7,
        name: artifactName("api-host", digest),
        expired: false,
        digest: `sha256:${sha256(archive)}`,
        created_at: "2026-12-30T10:00:00Z",
        workflow_run: { id: 70 },
      },
    ],
    run: {
      path: WORKFLOW,
      event: "push",
      head_branch: "main",
      head_sha: producer,
      run_attempt: 1,
      repository: { full_name: repository },
      head_repository: { full_name: repository },
    },
    comparison: { status: "ahead", merge_base_commit: { sha: producer } },
    // Each commit's parents, newest first. GitHub lists this history from a commit in pages of `page`.
    history: [
      [commit, [producer]],
      [producer, []],
    ],
    mainHistory: [
      [mainHead, [producer]],
      [producer, []],
    ],
    page: 100,
    jobs: [
      { name: compileJobName("api-host", digest), status: "completed", conclusion: "success" },
      { name: compileJobName("category-host", digest), status: "in_progress", conclusion: null },
    ],
  };
  change(answers);
  const calls = [];
  return {
    calls,
    json: async (path) => {
      calls.push(path);
      if (path.startsWith("actions/artifacts?"))
        return { total_count: answers.total ?? answers.artifacts.length, artifacts: answers.artifacts };
      if (path.startsWith("actions/workflows/"))
        return {
          workflow_runs: (answers.runs ?? []).filter(({ event }) => path.includes(`event=${event}&`)),
        };
      if (path === "git/ref/heads/main") return { object: { sha: mainHead } };
      if (path.includes(`...${mainHead}?`)) return answers.main;
      if (path.startsWith("compare/")) return answers.comparison;
      if (path.startsWith("commits?")) {
        const history = path.includes(mainHead) ? answers.mainHistory : answers.history;
        const from = history.findIndex(([sha]) => path === `commits?sha=${sha}&per_page=100`);
        return history
          .slice(from, from + answers.page)
          .map(([sha, parents]) => ({ sha, parents: parents.map((parent) => ({ sha: parent })) }));
      }
      if (/^actions\/runs\/\d+$/.test(path)) return answers.run;
      return { total_count: answers.jobs.total ?? answers.jobs.length, jobs: answers.jobs };
    },
    bytes: async (path) => {
      calls.push(path);
      return archive;
    },
  };
}
const wanted = { host: "api-host", digest, repository, commit };

describe("finding main's artifact", () => {
  it("accepts the one a trusted run made, even while the other host still compiles", async () => {
    const api = github();
    expect(await findArtifact(api, wanted)).toMatchObject({ id: 7, runId: 70 });
    expect(api.calls).toEqual([
      `actions/artifacts?name=native-api-host-${digest}&per_page=100`,
      "actions/runs/70",
      `compare/${producer}...${commit}?per_page=1`,
      "actions/runs/70/attempts/1/jobs?per_page=100",
    ]);
  });

  it("accepts one made from the release's own commit without a comparison", async () => {
    const api = github((answers) => {
      answers.run.head_sha = commit;
      answers.comparison = {};
    });
    expect(await findArtifact(api, wanted)).toMatchObject({ runId: 70 });
  });

  it("accepts one of a merge group only when main has the group's commit", async () => {
    for (const main of [merged, { ...merged, status: "identical" }]) {
      const api = github(inGroup(main));
      expect(await findArtifact(api, wanted)).toMatchObject({ id: 7, runId: 70 });
      expect(api.calls).toContain(`compare/${producer}...${mainHead}?per_page=1`);
    }
    // Also when the commit that asks contains the group's commit, or is it.
    const didNotMerge = "was made for a merge group that did not merge";
    await expect(findArtifact(github(inGroup(left)), wanted)).rejects.toThrow(didNotMerge);
    await expect(findArtifact(github(inGroup(left)), { ...wanted, commit: producer })).rejects.toThrow(didNotMerge);
    const newer = github((answers) => {
      inGroup(merged)(answers);
      answers.comparison.status = "behind";
    });
    await expect(findArtifact(newer, wanted)).rejects.toThrow("not part of this release");
  });

  describe("of a merge group, in the release's history", () => {
    const sha = (number) => number.toString(16).padStart(40, "0");
    const reads = (api) => api.calls.filter((path) => path.startsWith("commits?") && !path.includes(mainHead));
    const find = (history, page = 100) => {
      const api = github((answers) => {
        inGroup(merged)(answers);
        Object.assign(answers, { history, page });
      });
      return { api, found: findArtifact(api, wanted) };
    };
    /** A release `length` commits after the group's. */
    const line = (length) => {
      const shas = [commit, ...Array.from({ length: length - 1 }, (_, index) => sha(index + 1)), producer];
      return shas.map((own, index) => [own, shas.slice(index + 1, index + 2)]);
    };

    it("refuses one whose commit came in through another parent", async () => {
      // Main and the release contain the commit, so both comparisons say "ahead".
      const { api, found } = find([
        [commit, [sha(1), producer]],
        [producer, [sha(2)]],
        [sha(1), [sha(2)]],
        [sha(2), []],
      ]);
      await expect(found).rejects.toThrow("not in this release's own line of commits");
      expect(reads(api)).toHaveLength(1);
    });

    it("refuses one that main only has through another parent, also when the release is that commit", async () => {
      const api = github((answers) => {
        inGroup(merged)(answers);
        answers.mainHistory = [
          [mainHead, [sha(1), producer]],
          [producer, [sha(2)]],
          [sha(1), [sha(2)]],
          [sha(2), []],
        ];
      });
      for (const release of [commit, producer])
        await expect(findArtifact(api, { ...wanted, commit: release })).rejects.toThrow("did not merge");
    });

    it("finds the commit past a merge and on a later page", async () => {
      const { api, found } = find(
        [
          [commit, [sha(1), sha(9)]],
          [sha(9), [sha(2)]],
          [sha(1), [sha(2)]],
          [sha(2), [producer]],
          [producer, []],
        ],
        2,
      );
      expect(await found).toMatchObject({ runId: 70 });
      expect(reads(api)).toEqual([commit, sha(1)].map((at) => `commits?sha=${at}&per_page=100`));
    });

    it("looks back 2,000 commits and no further", async () => {
      const within = find(line(2000));
      expect(await within.found).toMatchObject({ runId: 70 });
      expect(reads(within.api)).toHaveLength(20);
      const beyond = find(line(2001));
      await expect(beyond.found).rejects.toThrow("not in this release's own line of commits");
      expect(reads(beyond.api)).toHaveLength(20);
    });

    it("refuses one when GitHub does not list the release itself", async () => {
      const { found } = find([[sha(1), [producer]]]);
      await expect(found).rejects.toThrow("not in this release's own line of commits");
    });
  });

  it("refuses what a failed attempt uploaded when a later attempt succeeds without uploading", async () => {
    const api = github((answers) => (answers.run.run_attempt = 2));
    const json = api.json;
    // The later attempt's jobs, which GitHub returns unless an attempt is named.
    api.json = async (path) => {
      const answer = await json(path);
      if (!path.includes("/attempts/1/")) return answer;
      return { ...answer, jobs: answer.jobs.map((job) => ({ ...job, conclusion: "failure" })) };
    };
    await expect(findArtifact(api, wanted)).rejects.toThrow("came from a run that was started again");
    // Also when the later attempt starts just after the run was read.
    const first = api.json;
    api.json = async (path) => {
      const answer = await first(path);
      return path === "actions/runs/70" ? { ...answer, run_attempt: 1 } : answer;
    };
    await expect(findArtifact(api, wanted)).rejects.toThrow("did not succeed");
  });

  it.each([
    ["last", (artifacts, other) => artifacts.push(other)],
    ["first", (artifacts, other) => artifacts.unshift(other)],
  ])("takes the newest of two trusted ones, also when GitHub lists it %s", async (_name, add) => {
    const newer = { id: 8, created_at: "2026-12-30T11:00:00Z", workflow_run: { id: 80 } };
    const api = github(({ artifacts }) => add(artifacts, { ...artifacts[0], ...newer }));
    expect(await findArtifact(api, wanted)).toMatchObject({ id: 8, runId: 80 });
  });

  it("ignores another run's artifact of the same name", async () => {
    const api = github((answers) =>
      answers.artifacts.unshift({ ...answers.artifacts[0], id: 6, workflow_run: { id: 60 } }),
    );
    const json = api.json;
    api.json = async (path) => {
      const answer = await json(path);
      return path === "actions/runs/60" ? { ...answer, event: "pull_request" } : answer;
    };
    expect(await findArtifact(api, wanted)).toMatchObject({ id: 7, runId: 70 });
  });

  it.each([
    ["there is none", (a) => (a.artifacts = []), "main has no artifact for it"],
    ["it has expired", (a) => (a.artifacts[0].expired = true), "main's artifact has expired"],
    ["GitHub lists more than it returns", (a) => (a.total = 101), "too many artifacts have this name"],
    ["GitHub returns another name", (a) => (a.artifacts[0].name = "other"), "main has no artifact"],
    ["it names no run", (a) => delete a.artifacts[0].workflow_run, "names no run"],
    ["another workflow made it", (a) => (a.run.path = ".github/workflows/platform-pr.yml"), "another workflow"],
    ["a pull request made it", (a) => (a.run.event = "pull_request"), "not made by a push to main or its merge queue"],
    ["a manual run made it", (a) => (a.run.event = "workflow_dispatch"), "not made by a push to main"],
    ["another branch made it", (a) => (a.run.head_branch = "codex/x"), "not made by a push to main"],
    ["a push to a queue branch made it", (a) => (a.run.head_branch = group), "not made by a push to main"],
    ["another branch's queue made it", (a) => (a.run.event = "merge_group"), "not made by a push to main"],
    ["a fork made it", (a) => (a.run.head_repository.full_name = "someone/chase-sets"), "another repository"],
    ["the fork is gone", (a) => (a.run.head_repository = null), "another repository"],
    ["another repository ran it", (a) => (a.run.repository.full_name = "someone/chase-sets"), "another repository"],
    ["its run was started again", (a) => (a.run.run_attempt = 2), "started again"],
    ["its run names no attempt", (a) => delete a.run.run_attempt, "started again"],
    ["its run names no commit", (a) => (a.run.head_sha = "main"), "names no commit"],
    ["its commit is newer than the release", (a) => (a.comparison.status = "behind"), "not part of this release"],
    ["its commit is on another line", (a) => (a.comparison.status = "diverged"), "not part of this release"],
    [
      "the comparison has another base",
      (a) => (a.comparison.merge_base_commit.sha = commit),
      "not part of this release",
    ],
    ["its job failed", (a) => (a.jobs[0].conclusion = "failure"), "did not succeed"],
    ["its job was cancelled", (a) => (a.jobs[0].conclusion = "cancelled"), "did not succeed"],
    ["its job still runs", (a) => (a.jobs[0].status = "in_progress"), "did not succeed"],
    ["no such job ran", (a) => a.jobs.shift(), "no single job"],
    ["its job compiled other inputs", (a) => (a.jobs[0].name = compileJobName("api-host", producer)), "no single job"],
    ["two such jobs ran", (a) => a.jobs.push(a.jobs[0]), "no single job"],
  ])("refuses it when %s", async (_name, change, message) => {
    await expect(findArtifact(github(change), wanted)).rejects.toThrow(message);
  });
});

describe("the hosts a run compiles", () => {
  const digests = (of) => async (root, host) => ({ digest: of[root][host] });
  const api = github((answers) => (answers.artifacts = []));
  const options = { root: "/group", commit, repository, api };
  const mine = { "api-host": "2", "category-host": "3" };

  it("are only those whose inputs its merge group changes", async () => {
    const digestOf = digests({ "/group": mine, "/base": { "api-host": "1", "category-host": "3" } });
    expect(await missingHosts({ ...options, base: "/base", digestOf })).toEqual([{ host: "api-host", digest: "2" }]);
    expect(api.calls).toHaveLength(1);
  });

  it("are all that have no artifact, after a push or when the base cannot be read", async () => {
    const all = Object.entries({ "category-host": "3", "api-host": "2" }).map(([host, digest]) => ({ host, digest }));
    expect(await missingHosts({ ...options, digestOf: digests({ "/group": mine }) })).toEqual(all);
    expect(await missingHosts({ ...options, base: "/base", digestOf: digests({ "/group": mine }) })).toEqual(all);
  });

  it("are given up once the merge group's branch is gone and main does not have its commit", async () => {
    const other = { ref: `refs/heads/${group}0` };
    const here = { ref: `refs/heads/${group}` };
    const calls = [];
    const watch = async (looks) => {
      const sleeps = [];
      calls.length = 0;
      let look;
      const json = async (path) => {
        calls.push(path.split("?")[0]);
        if (path === "git/ref/heads/main") return { object: { sha: commit } };
        if (path.startsWith("compare/")) return look.main;
        look = looks.shift();
        if (!look) throw new Error("no more looks");
        expect(path).toBe(`git/matching-refs/heads/${group}`);
        if (look.error) throw look.error;
        return look.refs;
      };
      const sleep = async (ms) => {
        sleeps.push(ms / 1000);
        if (looks.length === 0) throw new Error("still watching");
      };
      await untilGroupLeft({ json }, { branch: group, commit: producer }, { sleep });
      return sleeps;
    };
    const gone = { refs: [other], main: left };
    expect(await watch([{ refs: [here, other] }, gone, gone])).toEqual([60, 20]);
    // Main's commit is read after the branch, and compared by its id.
    const look = [`git/matching-refs/heads/${group}`, "git/ref/heads/main", `compare/${producer}...${commit}`];
    expect(calls).toEqual([look[0], ...look, ...look]);
    // A merged group's branch can be gone before main shows its commit, and a failed look proves nothing.
    await expect(watch([gone, { refs: [], main: merged }])).rejects.toThrow("still watching");
    await expect(watch([gone, { error: new Error("GitHub answered 503") }, gone])).rejects.toThrow("still watching");
  });
});

describe("an artifact's files", () => {
  const files = ["out/discovery-projections", "out/discovery-projections.build"];
  const program = `program ${buildId}`;
  const contents = { [files[0]]: program, [files[1]]: `${buildId}\n` };
  const describeFiles = (given) =>
    Object.fromEntries(Object.entries(given).map(([name, text]) => [name, { sha256: sha256(text), mode: "0555" }]));
  const unpack = (archive, overrides = {}) =>
    unpackArtifact(archive, {
      host: "category-host",
      digest,
      files,
      zipDigest: `sha256:${sha256(archive)}`,
      directory: join(root, "context"),
      ...overrides,
    });
  const archiveOf = (given, manifest = {}) =>
    zip({
      "manifest.json": JSON.stringify({ host: "category-host", digest, files: describeFiles(given), ...manifest }),
      ...given,
    });

  it("refuses a download that is not what the run uploaded", () => {
    const archive = archiveOf(contents);
    expect(() => unpack(archive, { zipDigest: `sha256:${"0".repeat(64)}` })).toThrow("not the file its run uploaded");
    expect(() => unpack(archive, { zipDigest: undefined })).toThrow("not the file its run uploaded");
  });

  it.runIf(unzipInstalled)("are written as the Dockerfile stage leaves them", () => {
    unpack(archiveOf(contents));
    expect(readdirSync(root)).toEqual(["context"]);
    expect(readdirSync(join(root, "context"))).toEqual(["out"]);
    for (const [name, text] of Object.entries(contents)) {
      expect(readFileSync(join(root, "context", name), "utf8")).toBe(text);
      if (linux) expect(statSync(join(root, "context", name)).mode & 0o777).toBe(0o555);
    }
  });

  it.runIf(unzipInstalled).each([
    ["is no archive", () => Buffer.from("not a zip"), "could not be unpacked"],
    ["has no manifest", () => zip(contents), "describes other inputs"],
    ["is another host's", () => archiveOf(contents, { host: "api-host" }), "describes other inputs"],
    ["has other inputs", () => archiveOf(contents, { digest: "e".repeat(64) }), "describes other inputs"],
    ["lacks a file", () => archiveOf({ [files[0]]: program }), "does not hold the host's files"],
    [
      "holds an undescribed file",
      () => archiveOf({ ...contents, "out/x": "" }, { files: describeFiles(contents) }),
      "does not hold",
    ],
    [
      "holds a path outside /out",
      () => archiveOf({ ...contents, "out/../../x": "" }),
      "does not hold the host's files",
    ],
    [
      "holds other bytes than described",
      () => archiveOf({ ...contents, [files[0]]: `${program}!` }, { files: describeFiles(contents) }),
      "is not the file main compiled",
    ],
    [
      "has a program without its build id",
      () => archiveOf({ ...contents, [files[0]]: "program" }),
      "does not match its program",
    ],
    ["has no valid build id", () => archiveOf({ ...contents, [files[1]]: "program\n" }), "does not match its program"],
    [
      "has an odd mode",
      () =>
        archiveOf(contents, {
          files: { ...describeFiles(contents), [files[1]]: { sha256: sha256(contents[files[1]]), mode: "4755" } },
        }),
      "no valid mode",
    ],
  ])("are refused, and nothing is left, when the artifact %s", (_name, archive, message) => {
    expect(() => unpack(archive())).toThrow(message);
    expect(readdirSync(root)).toEqual([]);
  });

  /** Stands in for the Docker build: writes what the host's stage would leave. */
  const docker =
    (written, calls = [], status = 0) =>
    async (command, args, { cwd }) => {
      calls.push({ command, args, cwd, dockerfile: readFileSync(args[args.indexOf("--file") + 1], "utf8") });
      const out = args[args.indexOf("--output") + 1].replace("type=local,dest=", "");
      mkdirSync(join(out, "out"));
      for (const [name, text] of Object.entries(written)) writeFileSync(join(out, name), text, { mode: 0o555 });
      return { status };
    };
  const compile = (run, given = digest) =>
    compileHost({
      root,
      host: "category-host",
      digest: given,
      directory: join(root, "host"),
      run,
      digestOf: async () => ({ digest, files }),
    });

  it.runIf(unzipInstalled)("survive the way from the compile job to a release", async () => {
    write("Dockerfile", dockerfile);
    const calls = [];
    await compile(docker(contents, calls));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "docker", cwd: root });
    expect(calls[0].dockerfile).toBe(
      `${dockerfile}\nFROM scratch AS release-host-files\nCOPY --from=category-host /out/ /out/\n`,
    );
    // From cold, and with no argument that a release does not pass.
    expect(calls[0].args).toContain("--no-cache");
    expect(calls[0].args.join(" ")).not.toMatch(/cache-from|cache-to|build-arg|build-context/);
    const uploaded = zip(
      Object.fromEntries(
        ["manifest.json", ...files].map((name) => [name, readFileSync(join(root, "host", name), "utf8")]),
      ),
    );
    unpack(uploaded);
    expect(readFileSync(join(root, "context", files[0]), "utf8")).toBe(program);
  });

  it.each([
    ["its inputs are not those it was given", () => compile(docker(contents), "e".repeat(64)), "has other inputs"],
    ["the build fails", () => compile(docker(contents, [], 1)), "did not compile (1)"],
    ["a file is missing", () => compile(docker({ [files[0]]: program })), "did not leave the files"],
    [
      "the program lacks its build id",
      () => compile(docker({ ...contents, [files[0]]: "x" })),
      "does not match its program",
    ],
  ])("are not uploaded when %s", async (_name, run, message) => {
    write("Dockerfile", dockerfile);
    await expect(run()).rejects.toThrow(message);
    expect(existsSync(join(root, "host/manifest.json"))).toBe(false);
  });
});

describe("a release's hosts", () => {
  const program = "api program";
  const file = "out/chase-sets-platform-api";
  const archive = zip({
    "manifest.json": JSON.stringify({
      host: "api-host",
      digest,
      files: { [file]: { sha256: sha256(program), mode: "0555" } },
    }),
    [file]: program,
  });
  const reuse = (api, digestOf = async () => ({ digest, files: [file] })) =>
    reuseHosts({ root, commit, repository, directory: join(root, "hosts"), api, digestOf });

  it.runIf(unzipInstalled)("are taken one by one: a refused host compiles, the other is reused", async () => {
    // Both hosts get the API host's artifact, which only fits one of them.
    const results = await reuse(
      github((answers) => {
        answers.artifacts.push({ ...answers.artifacts[0], name: artifactName("category-host", digest) });
        answers.jobs[1] = { ...answers.jobs[0], name: compileJobName("category-host", digest) };
      }, archive),
    );
    expect(results).toEqual([
      { host: "category-host", digest, reason: "the artifact describes other inputs" },
      { host: "api-host", digest, runId: 70, context: join(root, "hosts", "api-host") },
    ]);
    expect(readFileSync(join(root, "hosts/api-host", file), "utf8")).toBe(program);
    expect(existsSync(join(root, "hosts/category-host"))).toBe(false);
  });

  it("all compile when GitHub, the download or the inputs fail", async () => {
    const down = github();
    down.json = async () => {
      throw new Error("GitHub answered 503 for actions/artifacts");
    };
    const lost = github();
    lost.bytes = async () => {
      throw new Error("GitHub answered 410 for actions/artifacts/7/zip");
    };
    const unreadable = async () => {
      throw new Error("no such stage\nat line 1");
    };
    for (const [results, reason] of [
      [await reuse(down), "GitHub answered 503 for actions/artifacts"],
      [(await reuse(lost)).slice(1), "GitHub answered 410 for actions/artifacts/7/zip"],
      [await reuse(github(), unreadable), "no such stage"],
    ]) {
      for (const result of results) {
        expect(result.reason).toBe(reason);
        expect(result).not.toHaveProperty("context");
      }
    }
  });

  describe("while main compiles them", () => {
    const category = { name: compileJobName("category-host", digest), status: "completed", conclusion: "success" };
    const compiling = { name: compileJobName("api-host", digest), status: "in_progress", conclusion: null };
    const planning = { name: "Find hosts to compile", status: "in_progress", conclusion: null };
    /**
     * A release that needs only the API host, on a clock that moves when it sleeps. `answers.jobs` starts with that
     * host's job. `events` change GitHub's answers at the given second.
     */
    const waitFor = async (events = {}, setup = () => {}) => {
      let seconds = 0;
      let answers;
      const made = {
        id: 7,
        name: artifactName("api-host", digest),
        expired: false,
        digest: `sha256:${sha256(archive)}`,
        created_at: "2026-12-31T10:00:00Z",
        workflow_run: { id: 70 },
      };
      const api = github((given) => {
        answers = given;
        given.run = { id: 70, status: "in_progress", ...given.run };
        given.runs = [given.run];
        given.artifacts = [];
        given.jobs = [{ ...compiling }, category];
        setup(given, made);
      }, archive);
      const finish = () => {
        answers.jobs[0] = { ...compiling, status: "completed", conclusion: "success" };
        answers.artifacts = [made];
      };
      const pending = Object.entries(events).map(([at, change]) => [Number(at), change]);
      const results = await reuseHosts({
        root,
        commit,
        repository,
        directory: join(root, "hosts"),
        api,
        digestOf: async (_root, host) => {
          if (host !== "api-host") throw new Error("not this one");
          return { digest, files: [file] };
        },
        now: () => seconds * 1000,
        sleep: async (ms) => {
          expect(ms).toBeGreaterThanOrEqual(0);
          seconds += ms / 1000;
          while (pending.length > 0 && pending[0][0] <= seconds) pending.shift()[1]({ answers, finish, made, api });
        },
      });
      expect(results[0]).toEqual({ host: "category-host", digest: undefined, reason: "not this one" });
      return { result: results[1], seconds, calls: api.calls };
    };
    const lists = (calls) => calls.filter((path) => path.startsWith("actions/workflows/"));

    it.runIf(unzipInstalled)("does not wait or look for a run when the artifact is there", async () => {
      const { result, seconds, calls } = await waitFor({}, (answers, made) => {
        answers.jobs[0] = { ...compiling, status: "completed", conclusion: "success" };
        answers.artifacts = [made];
      });
      expect(result).toEqual({ host: "api-host", digest, runId: 70, context: join(root, "hosts", "api-host") });
      expect(seconds).toBe(0);
      expect(lists(calls)).toEqual([]);
    });

    it.runIf(unzipInstalled)("takes the artifact once the job has made it", async () => {
      const { result, seconds, calls } = await waitFor({ 100: ({ finish }) => finish() });
      expect(result).toEqual({
        host: "api-host",
        digest,
        runId: 70,
        context: join(root, "hosts", "api-host"),
        waited: "waited 105 s for run 70 to compile it, until its job ended with success",
      });
      expect(seconds).toBe(105);
      expect(lists(calls)).toEqual([
        "actions/workflows/native-release-hosts.yml/runs?branch=main&event=push&per_page=20",
        "actions/workflows/native-release-hosts.yml/runs?event=merge_group&per_page=20",
      ]);
    });

    it.runIf(unzipInstalled)("waits for the merge group's run, not for the push that waits behind it", async () => {
      const { result } = await waitFor({ 60: ({ finish }) => finish() }, (answers) => {
        const push = { ...answers.run, id: 71, created_at: "2026-12-31T10:12:00Z" };
        inGroup(merged)(answers);
        answers.run.created_at = "2026-12-31T10:00:00Z";
        answers.runs.push(push);
      });
      expect(result).toMatchObject({ runId: 70, waited: expect.stringContaining("waited 60 s for run 70") });
    });

    it.runIf(unzipInstalled)("waits for a queued run of its own commit that has not named its jobs", async () => {
      const { result } = await waitFor(
        {
          30: ({ answers }) => (answers.jobs = [{ ...compiling, status: "queued" }, category]),
          60: ({ finish }) => finish(),
        },
        (answers) => {
          answers.run.head_sha = commit;
          answers.run.status = "queued";
          answers.jobs = [planning];
        },
      );
      expect(result).toMatchObject({ runId: 70, waited: expect.stringContaining("waited 60 s for run 70") });
    });

    it.runIf(unzipInstalled)("looks once more when GitHub lists the artifact late", async () => {
      const { result, seconds } = await waitFor({
        30: ({ answers, finish }) => {
          finish();
          answers.artifacts = [];
        },
        45: ({ finish }) => finish(),
      });
      expect(result).toMatchObject({ runId: 70 });
      expect(seconds).toBe(45);
    });

    it.runIf(unzipInstalled)("goes on through a failed read", async () => {
      const { result } = await waitFor({
        15: ({ api }) => {
          const json = api.json;
          api.json = async () => {
            api.json = json;
            throw new Error("GitHub answered 502");
          };
        },
        60: ({ finish }) => finish(),
      });
      expect(result).toMatchObject({ runId: 70, waited: expect.stringContaining("waited 60 s") });
    });

    it("stops when GitHub no longer answers", async () => {
      const { result, seconds } = await waitFor({
        30: ({ api }) => {
          api.json = async () => {
            throw new Error("GitHub answered 503");
          };
        },
      });
      expect(result).toEqual({
        host: "api-host",
        digest,
        reason: "GitHub answered 503",
        waited: "waited 60 s for run 70 to compile it, until GitHub did not answer",
      });
      expect(seconds).toBe(60);
    });

    it.each(["failure", "cancelled", "timed_out"])("compiles at once when the job ends with %s", async (conclusion) => {
      const { result, seconds } = await waitFor({
        40: ({ answers }) => (answers.jobs[0] = { ...compiling, status: "completed", conclusion }),
      });
      expect(result).toEqual({
        host: "api-host",
        digest,
        reason: "main has no artifact for it",
        waited: `waited 45 s for run 70 to compile it, until its job ended with ${conclusion}`,
      });
      expect(seconds).toBe(45);
    });

    it("compiles when the time limit is reached", async () => {
      const { result, seconds } = await waitFor();
      expect(result).toEqual({
        host: "api-host",
        digest,
        reason: "main has no artifact for it",
        waited: "waited 900 s for run 70 to compile it, until the time limit was reached",
      });
      expect(seconds * 1000).toBe(WAIT_LIMIT_MS);
    });

    it.runIf(unzipInstalled)("still checks what the job made", async () => {
      const { result } = await waitFor({
        15: ({ answers, finish }) => {
          finish();
          answers.artifacts[0].digest = `sha256:${"0".repeat(64)}`;
        },
      });
      expect(result.reason).toBe("the artifact is not the file its run uploaded");
      expect(result).not.toHaveProperty("context");
    });

    it.each([
      ["no run is active", (a) => (a.run.status = "completed")],
      ["GitHub lists no run", (a) => (a.runs = [])],
      ["the run compiles other inputs", (a) => (a.jobs[0].name = compileJobName("api-host", producer))],
      ["the run compiles only the other host", (a) => a.jobs.shift()],
      ["an older commit's run has not named its jobs", (a) => (a.jobs = [planning])],
      ["GitHub lists more jobs than it returns", (a) => (a.jobs = Object.assign([compiling], { total: 101 }))],
      ["another workflow's run has that job", (a) => (a.run.path = ".github/workflows/platform-pr.yml")],
      ["a pull request's run has that job", (a) => (a.run.event = "pull_request")],
      ["another branch's run has that job", (a) => (a.run.head_branch = "codex/x")],
      ["a fork's run has that job", (a) => (a.run.head_repository.full_name = "someone/chase-sets")],
      ["a newer commit's run has that job", (a) => (a.comparison.status = "behind")],
      ["the run of a merge group that left has that job", inGroup(left)],
      ["a run that was started again has that job", (a) => (a.run.run_attempt = 2)],
    ])("does not wait when %s", async (_name, setup) => {
      const { result, seconds } = await waitFor({}, setup);
      expect(result).toEqual({ host: "api-host", digest, reason: "main has no artifact for it" });
      expect(seconds).toBe(0);
    });
  });

  it("are named in the log, the summary and the build's arguments", () => {
    const env = {
      GITHUB_STEP_SUMMARY: join(root, "summary"),
      GITHUB_OUTPUT: join(root, "output"),
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: repository,
    };
    const logs = [];
    const results = [
      { host: "category-host", digest, runId: 70, context: "/t/category-host" },
      { host: "api-host", reason: "a | b", waited: "waited 480 s for run 71" },
    ];
    report(env, results, (line) => logs.push(line));
    expect(logs).toEqual([
      `category-host: reuses the files compiled by run 70 (inputs ${digest}).`,
      "api-host: waited 480 s for run 71.",
      "api-host: compiles in this build, because a | b (inputs unknown).",
    ]);
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
    expect(summary).toContain(
      `| category-host | reused from run [70](https://github.com/${repository}/actions/runs/70) | \`${digest}\` |\n`,
    );
    expect(summary).toContain("| api-host | compiled here: a   b; waited 480 s for run 71 | `unknown` |\n");
    expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toBe("contexts=category-host=/t/category-host\n");
  });

  it("are looked up with a token that goes only to GitHub's API, and a refusal is an error", async () => {
    const requests = [];
    const fetch = async (url, { headers }) => {
      requests.push([url, headers.authorization]);
      return new Response("{}", { status: requests.length === 1 ? 200 : 403 });
    };
    const api = githubApi({ token: "synthetic", repository, fetch });
    expect(await api.json("actions/runs/1")).toEqual({});
    await expect(api.bytes("actions/artifacts/1/zip?x=1")).rejects.toThrow(
      "GitHub answered 403 for actions/artifacts/1/zip",
    );
    expect(requests[0]).toEqual([`https://api.github.com/repos/${repository}/actions/runs/1`, "Bearer synthetic"]);
  });

  it("never fail the release's step", () => {
    const output = join(root, "output");
    const result = spawnSync(process.execPath, ["scripts/native-release-hosts.mjs", "reuse", join(root, "missing")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_OUTPUT: output },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.match(/compiles in this build/g)).toHaveLength(2);
    expect(readFileSync(output, "utf8")).toBe("contexts=\n");
  });
});

describe("the workflows", () => {
  const read = (file) => parse(readFileSync(file, "utf8"));
  const readOnly = { actions: "read", contents: "read" };

  it("compiles for merge groups and main only, from cold, and with nothing another job can write", () => {
    const source = readFileSync(WORKFLOW, "utf8");
    const workflow = parse(source);
    expect(Object.keys(workflow.on)).toEqual(["merge_group", "push"]);
    expect(workflow.on.merge_group).toEqual({ types: ["checks_requested"] });
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["plan", "compile"]);
    const steps = Object.values(workflow.jobs).flatMap((job) => {
      expect(job.permissions).toEqual(readOnly);
      expect(job).not.toHaveProperty("environment");
      return job.steps;
    });
    // No cache action, no BuildKit cache and no download.
    expect(new Set(steps.flatMap(({ uses }) => uses?.split("@")[0] ?? []))).toEqual(
      new Set(["actions/checkout", "docker/setup-buildx-action", "actions/upload-artifact"]),
    );
    expect(steps.find(({ uses }) => uses?.startsWith("docker/")).with["cache-binary"]).toBe(false);
    expect(JSON.stringify(workflow)).not.toMatch(/secrets\.|cache-from|cache-to|type=gha/);
    // The inputs' roots, so that a push that changes a host always gets here.
    for (const path of [
      "Dockerfile",
      ".dockerignore",
      "scripts/native-host-sources.mjs",
      "bounded-contexts/**",
      "infrastructure/**",
    ])
      expect(workflow.on.push.paths).toContain(path);
    for (const [, root] of dockerfile.matchAll(/source=(deployables\/\S+?),/g))
      expect(workflow.on.push.paths).toContain(`${root}/**`);
  });

  it("gives a merge group's plan the commit the group is built on", () => {
    const [checkout, base, look] = read(WORKFLOW).jobs.plan.steps;
    expect(checkout.with["fetch-depth"]).toBe(2);
    expect(base).toMatchObject({
      if: "github.event_name == 'merge_group'",
      env: { BASE_SHA: "${{ github.event.merge_group.base_sha }}" },
    });
    expect(base.run).toContain('git worktree add --quiet --detach "$RUNNER_TEMP/base" "$BASE_SHA"');
    expect(look.run).toBe("node ./scripts/native-release-hosts.mjs plan .");
  });

  it("uploads under the names a release looks for, once per set of inputs", () => {
    const { compile } = read(WORKFLOW).jobs;
    const fill = (text) => text.replace("${{ matrix.host }}", "api-host").replace("${{ matrix.digest }}", digest);
    expect(fill(compile.name)).toBe(compileJobName("api-host", digest));
    const upload = compile.steps.at(-1);
    expect(fill(upload.with.name)).toBe(artifactName("api-host", digest));
    expect(upload.with["if-no-files-found"]).toBe("error");
    expect(compile.concurrency).toEqual({
      group: "native-release-hosts-${{ matrix.host }}-${{ matrix.digest }}",
      "cancel-in-progress": false,
      queue: "max",
    });
    const again = compile.steps.findIndex(({ id }) => id === "again");
    for (const step of compile.steps.slice(again + 1)) expect(step.if).toBe("steps.again.outputs.missing != '[]'");
  });

  it("lets a release look before it builds, without its registry token and with a bounded wait", () => {
    const job = read(".github/workflows/platform-production.yml").jobs["build-image"];
    expect(job.permissions).toEqual(readOnly);
    const index = job.steps.findIndex(({ id }) => id === "native_hosts");
    const look = job.steps[index];
    expect(look).toMatchObject({ if: "inputs.staging_recovery_only != true", "continue-on-error": true });
    // Room for the wait and the downloads, and a build that still has its 30 minutes after the longest wait.
    expect(look["timeout-minutes"] * 60_000).toBeGreaterThanOrEqual(WAIT_LIMIT_MS + 2 * 60_000);
    expect(look["timeout-minutes"]).toBeLessThanOrEqual(18);
    expect(job["timeout-minutes"] * 60_000).toBe(WAIT_LIMIT_MS + 30 * 60_000);
    expect(look.env).toEqual({
      GITHUB_TOKEN: "${{ github.token }}",
      RELEASE_COMMIT: "${{ needs.resolve-release.outputs.release_commit }}",
    });
    expect(look.run).toContain('git archive "$GITHUB_SHA" scripts/native-release-hosts.mjs ');
    expect(look.run).toContain(
      'cd "$RUNNER_TEMP"\nnode ./scripts/native-release-hosts.mjs reuse "$GITHUB_WORKSPACE"\n',
    );
    expect(JSON.stringify(job.steps)).not.toMatch(/actions\/cache|type=gha|type=local/);
    // Before doctl signs the runner in.
    expect(index).toBeLessThan(job.steps.findIndex(({ uses }) => uses?.startsWith("digitalocean/")));
    const build = job.steps.find(({ name }) => name === "Build release image");
    expect(build.env.NATIVE_HOST_CONTEXTS).toBe("${{ steps.native_hosts.outputs.contexts }}");
    expect(build.env).not.toHaveProperty("GITHUB_TOKEN");
  });

  it("extracts a script that needs nothing else from the commit", () => {
    const source = readFileSync("scripts/native-release-hosts.mjs", "utf8");
    for (const [, module] of source.matchAll(/^(?:import|\}).* from "([^"]+)";$/gm)) expect(module).toMatch(/^node:/);
    expect(HOSTS).toEqual(["category-host", "api-host"]);
  });
});
