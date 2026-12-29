import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nativeCrateClosure, nativeHostRootCrate, projectNativeHostSources } from "./native-host-sources.mjs";

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "native-host-sources-"));
  scratch.push(dir);
  return dir;
}

function write(root, file, contents) {
  const target = path.join(root, ...file.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function crate(root, dir, name, dependencies = "") {
  write(
    root,
    `${dir}/Cargo.toml`,
    `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n${dependencies}`,
  );
  write(root, `${dir}/src/lib.rs`, `// ${name}\n`);
}

function files(root) {
  const found = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else found.push(relative);
    }
  };
  walk(root, "");
  return found.sort();
}

// The worker crate reaches every dependency kind: normal, dev, build and target-specific.
function context() {
  const root = tempDir();
  crate(
    root,
    nativeHostRootCrate,
    "worker",
    [
      '[dependencies]\nnormal = { path = "../../../infrastructure/normal" }\nserde = "1"',
      '[dev-dependencies]\ndev = { path = "../../../infrastructure/dev" }',
      "[target.'cfg(windows)'.dependencies]\nwindows-only = { path = \"../../../bounded-contexts/windows-only\" }",
    ].join("\n\n"),
  );
  crate(root, "infrastructure/normal", "normal", '[build-dependencies]\nbuilt = { path = "../built" }');
  crate(root, "infrastructure/dev", "dev");
  crate(root, "infrastructure/built", "built");
  crate(root, "bounded-contexts/windows-only", "windows-only");
  crate(root, "infrastructure/unrelated", "unrelated");
  write(root, "infrastructure/normal/fixtures/binds.ndjson", "{}\n");
  write(root, "infrastructure/normal/README.md", "normal\n");
  write(root, "infrastructure/projection.ts", "export {};\n");
  return root;
}

describe("native host sources", () => {
  it("follows every path dependency kind and nothing else", () => {
    expect(nativeCrateClosure(context())).toEqual([
      "bounded-contexts/windows-only",
      nativeHostRootCrate,
      "infrastructure/built",
      "infrastructure/dev",
      "infrastructure/normal",
    ]);
  });

  it("projects each crate in the closure file for file and leaves the rest of the context behind", () => {
    const root = context();
    const out = tempDir();
    projectNativeHostSources(root, out);
    expect(files(out)).toEqual([
      "bounded-contexts/windows-only/Cargo.toml",
      "bounded-contexts/windows-only/src/lib.rs",
      `${nativeHostRootCrate}/Cargo.toml`,
      `${nativeHostRootCrate}/src/lib.rs`,
      "infrastructure/built/Cargo.toml",
      "infrastructure/built/src/lib.rs",
      "infrastructure/dev/Cargo.toml",
      "infrastructure/dev/src/lib.rs",
      "infrastructure/normal/Cargo.toml",
      "infrastructure/normal/README.md",
      "infrastructure/normal/fixtures/binds.ndjson",
      "infrastructure/normal/src/lib.rs",
    ]);
    for (const file of files(out)) {
      expect(readFileSync(path.join(out, file)), file).toEqual(readFileSync(path.join(root, file)));
    }
  });

  it("projects another host's closure when its root crate is named", () => {
    const root = context();
    crate(
      root,
      "deployables/other/native",
      "other",
      '[dependencies]\nbuilt = { path = "../../../infrastructure/built" }',
    );
    const out = tempDir();
    expect(projectNativeHostSources(root, out, "deployables/other/native")).toEqual([
      "deployables/other/native",
      "infrastructure/built",
    ]);
    expect(files(out)).toEqual([
      "deployables/other/native/Cargo.toml",
      "deployables/other/native/src/lib.rs",
      "infrastructure/built/Cargo.toml",
      "infrastructure/built/src/lib.rs",
    ]);
  });

  it("refuses a path dependency the build context leaves out", () => {
    const root = context();
    rmSync(path.join(root, "infrastructure", "dev"), { recursive: true });
    expect(() => nativeCrateClosure(root)).toThrow(/is not in the build context .*check \.dockerignore/);
  });

  it("refuses a path dependency outside the build context", () => {
    const outer = tempDir();
    crate(outer, "outside", "outside");
    const root = path.join(outer, "context");
    crate(root, nativeHostRootCrate, "worker", '[dependencies]\noutside = { path = "../../../../outside" }');
    expect(() => nativeCrateClosure(root)).toThrow(/outside the build context/);
  });

  it.skipIf(process.platform === "win32")("refuses anything but regular files and directories", () => {
    const root = context();
    symlinkSync("../README.md", path.join(root, "infrastructure", "normal", "fixtures", "linked.md"));
    expect(() => projectNativeHostSources(root, tempDir())).toThrow(/only regular files and directories/);
  });

  it.skipIf(process.platform === "win32")("refuses a crate directory or manifest that links elsewhere", () => {
    const linkedCrate = context();
    rmSync(path.join(linkedCrate, "infrastructure", "dev"), { recursive: true });
    symlinkSync("unrelated", path.join(linkedCrate, "infrastructure", "dev"));
    expect(() => nativeCrateClosure(linkedCrate)).toThrow(/host crates must not be links/);

    const linkedManifest = context();
    rmSync(path.join(linkedManifest, "infrastructure", "dev", "Cargo.toml"));
    symlinkSync("../unrelated/Cargo.toml", path.join(linkedManifest, "infrastructure", "dev", "Cargo.toml"));
    expect(() => nativeCrateClosure(linkedManifest)).toThrow(/host manifests must not be links/);
  });
});
