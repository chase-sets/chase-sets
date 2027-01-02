#!/usr/bin/env node
// Checks the product image without Node (--target native-platform of the Dockerfile): that it holds only the files
// named here, that the user it runs as can change none of them, and that its programs start in it.
// Usage: node scripts/native-platform-image.mjs <image> [<today's runtime image>]
// With the second image it also prints both sizes and compares what the picture maker makes in each.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const API = "/usr/local/bin/chase-sets-platform-api";
const WORKER = "/usr/local/bin/chase-sets-discovery-projections";
const PICTURES = "/usr/local/bin/chase-sets-catalog-picture-maker";
const LIBRARY = "/app/lib/libvips-cpp.so";
const SCHEMA = "/usr/local/share/chase-sets/schema.json";
const USER = 1000;

const PROGRAMS = [API, WORKER, PICTURES, "/bin/sh", "/bin/sleep"];
const DATA = [LIBRARY, SCHEMA, "/usr/local/share/chase-sets/discovery-projections.build"];
// Extending either list is a decision: what is added runs in production.
const PATTERNS = [
  /^\/app\/deployables\/agent-apps\/build\/[a-z0-9-]+\.html$/,
  // glibc, its loader and the C++ library, where the base image has them.
  /^(?:\/usr)?\/lib(?:64)?\/(?:[a-z0-9_]+-linux-gnu\/)?(?:ld-linux-[a-z0-9-]+|lib(?:c|m|gcc_s|stdc\+\+|pthread|dl|resolv))\.so\.\d+$/,
];
// A container runtime puts these there for every image.
const RUNTIME = /^\/(?:\.dockerenv|etc\/(?:hostname|hosts|mtab|resolv\.conf)|(?:dev|proc|sys)(?:\/.*)?)$/;
const WRITABLE = "/tmp";
// Node's own text, so that it is found under any name. No host has it.
const NODE = Buffer.from("NODE_PENDING_DEPRECATION");

const textOf = (buffer) => buffer.subarray(0, (buffer.indexOf(0) + 1 || buffer.length + 1) - 1).toString("utf8");

/** What a tar archive holds, as docker export writes it. */
export function* entriesOf(tar) {
  let named;
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const header = tar.subarray(at, at + 512);
    const number = (from, length) => Number.parseInt(textOf(header.subarray(from, from + length)).trim() || "0", 8);
    const size = number(124, 12);
    if (!Number.isSafeInteger(size)) throw new Error("the image holds a file this check cannot read");
    const content = tar.subarray(at + 512, at + 512 + size);
    const type = String.fromCharCode(header[156] || 48);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "g") continue;
    if (type === "x") {
      named = /^\d+ path=(.*)$/m.exec(content.toString("utf8"))?.[1];
      continue;
    }
    if (type === "L") {
      named = textOf(content);
      continue;
    }
    const prefix = textOf(header.subarray(345, 500));
    const path = named ?? (prefix ? `${prefix}/` : "") + textOf(header.subarray(0, 100));
    named = undefined;
    yield {
      path: `/${path.replace(/^\.?\//, "").replace(/\/$/, "")}`,
      type: { 0: "file", 1: "hard link", 2: "link", 5: "directory" }[type] ?? "special file",
      mode: number(100, 8),
      uid: number(108, 8),
      gid: number(116, 8),
      content,
    };
  }
}

/** What is wrong with the files of an image, in words. */
export function problemsOf(entries) {
  const problems = [];
  const missing = new Set([...PROGRAMS, ...DATA]);
  for (const { path, type, mode, uid, gid, content } of entries) {
    if (RUNTIME.test(path)) continue;
    const tell = (problem) => problems.push(`${path} ${problem}`);
    missing.delete(path);
    if (mode & 0o6000) tell("changes the user or group it runs as");
    const isWritable = mode & 0o002 || (uid === USER && mode & 0o200) || (gid === USER && mode & 0o020);
    // An owner can give itself the right, too.
    if (path !== WRITABLE && type !== "link" && (isWritable || uid === USER)) tell(`can be changed by user ${USER}`);
    if (type === "directory") continue;
    if (type !== "file") tell(`is a ${type}`);
    const isKnown = [...PROGRAMS, ...DATA].includes(path) || PATTERNS.some((pattern) => pattern.test(path));
    if (!isKnown) tell("is not a file this image is known to need");
    if (content.includes(NODE)) tell("is Node or contains it");
    if (PROGRAMS.includes(path) && (mode & 0o005) !== 0o005) tell(`cannot be run by user ${USER}`);
  }
  for (const path of missing) problems.push(`${path} is missing`);
  return problems;
}

/** What is wrong with an image's settings, in words. */
export function settingProblemsOf({ User, Env, Entrypoint, Cmd, WorkingDir }) {
  const wanted = {
    User: `${USER}:${USER}`,
    Env: ["NODE_ENV=production", "PATH=/usr/local/bin:/bin"],
    Entrypoint: [],
    Cmd: [API],
    WorkingDir: "/app",
  };
  const found = { User, Env: [...(Env ?? [])].sort(), Entrypoint: Entrypoint ?? [], Cmd, WorkingDir };
  return Object.keys(wanted)
    .filter((name) => JSON.stringify(found[name]) !== JSON.stringify(wanted[name]))
    .map((name) => `${name} is ${JSON.stringify(found[name])} and not ${JSON.stringify(wanted[name])}`);
}

/** A PNG with something to shrink and encode. */
function picture(width = 66, height = 92) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let at = 0; at < rows.length; at += 1) rows[at] = at % (width * 3 + 1) ? (at * 7 + (at >> 5)) % 251 : 0;
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function docker(args, input) {
  const { error, status, stdout, stderr } = spawnSync("docker", args, {
    input,
    timeout: 300_000,
    maxBuffer: 1 << 28,
  });
  if (error) throw error;
  return { status, stdout, text: `${stdout}${stderr}` };
}

function docked(args) {
  const { status, stdout, text } = docker(args);
  if (status !== 0) throw new Error(`docker ${args[0]} failed: ${text.trim()}`);
  return stdout.toString().trim();
}

/** Every file of an image. The container is never started. */
function filesOf(image) {
  const directory = mkdtempSync(join(tmpdir(), "native-platform-image-"));
  const container = docked(["create", image]);
  try {
    const tar = join(directory, "image.tar");
    docked(["export", "--output", tar, container]);
    return [...entriesOf(readFileSync(tar))];
  } finally {
    docker(["rm", "--force", "--volumes", container]);
    rmSync(directory, { recursive: true, force: true });
  }
}

// What each program does without settings, a network or a file it can write outside /tmp.
const STARTS = [
  { args: [API], status: 1, says: /PLATFORM_API_/ },
  { args: [API, "activate-agent-grant-revocation", "--support"], status: 0, says: /^\{"supportVersion":\d+\}$/m },
  { args: [API, "report-session-generation-capability", SCHEMA], status: 0, says: /^\{.*\}$/m },
  { args: [API, "bootstrap", SCHEMA], status: 1, says: /DATABASE_URL/ },
  { args: [WORKER], status: 1, says: /^\{"level":"error","type":"native-host\.failed","text":"configuration"/m },
  { args: ["sh", "-lc", `sleep 0 && [ ${API} -ef ${API} ]`], status: 0, says: /^$/ },
];

function picturesOf(image) {
  const asked = Buffer.from(`${JSON.stringify({ encoded: false, corner: 0.05, held: [] })}\n`);
  const args = ["run", "--rm", "-i", "--read-only", "--network=none", image, PICTURES, LIBRARY];
  const { status, stdout, text } = docker(args, Buffer.concat([asked, picture()]));
  if (status !== 0) throw new Error(`The picture maker ended with ${status} in ${image}: ${text.slice(0, 500)}`);
  const sizes = JSON.parse(stdout.subarray(0, stdout.indexOf("\n"))).sizes?.length;
  if (sizes !== 6) throw new Error(`The picture maker made ${sizes} sizes and not 6 in ${image}.`);
  return createHash("sha256").update(stdout).digest("hex");
}

const megabytes = (image) => Number(docked(["image", "inspect", "--format", "{{.Size}}", image])) / 1e6;

export function checkImage(image, today, log = console.log) {
  if (!image) throw new Error("Usage: native-platform-image.mjs <image> [<today's runtime image>]");
  const files = filesOf(image);
  const settings = JSON.parse(docked(["image", "inspect", "--format", "{{json .Config}}", image]));
  const problems = [...problemsOf(files), ...settingProblemsOf(settings)];
  if (problems.length > 0) throw new Error(`The image is not as it must be:\n${problems.join("\n")}`);
  log(
    `It holds only the ${files.filter(({ path, type }) => type === "file" && !RUNTIME.test(path)).length} files it needs.`,
  );
  for (const { args, status, says } of STARTS) {
    const told = docker(["run", "--rm", "--read-only", "--tmpfs=/tmp", "--network=none", image, ...args]);
    if (told.status !== status || !says.test(told.text.trim()))
      throw new Error(
        `${args.join(" ")} ended with ${told.status}, not ${status}, or said something else:\n${told.text}`,
      );
    log(`As expected: ${args.join(" ")}`);
  }
  const made = picturesOf(image);
  log(`The picture maker made 6 sizes: ${made}`);
  log(`Size: ${megabytes(image).toFixed(0)} MB`);
  if (!today) return;
  if (picturesOf(today) !== made) throw new Error("The picture maker makes other pictures in today's image.");
  log("It makes the same bytes in today's image.");
  log(`Size of today's image: ${megabytes(today).toFixed(0)} MB`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    checkImage(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
