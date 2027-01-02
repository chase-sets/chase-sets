import { describe, expect, it } from "vitest";
import { entriesOf, problemsOf, settingProblemsOf } from "./native-platform-image.mjs";

const file = (path, over = {}) => ({
  path,
  type: "file",
  mode: 0o555,
  uid: 0,
  gid: 0,
  content: Buffer.from("x"),
  ...over,
});
const directory = (path, over = {}) => file(path, { type: "directory", mode: 0o755, ...over });
const data = (path) => file(path, { mode: 0o644 });
const image = [
  directory("/app"),
  directory("/tmp", { mode: 0o1777 }),
  directory("/proc"),
  data("/etc/resolv.conf"),
  file("/bin/sh"),
  file("/bin/sleep"),
  file("/lib/x86_64-linux-gnu/libc.so.6", { mode: 0o755 }),
  data("/usr/lib/x86_64-linux-gnu/libstdc++.so.6"),
  file("/lib64/ld-linux-x86-64.so.2", { mode: 0o755 }),
  file("/usr/local/bin/chase-sets-platform-api"),
  file("/usr/local/bin/chase-sets-discovery-projections"),
  file("/usr/local/bin/chase-sets-catalog-picture-maker"),
  data("/usr/local/share/chase-sets/discovery-projections.build"),
  data("/usr/local/share/chase-sets/schema.json"),
  data("/app/lib/libvips-cpp.so"),
  data("/app/deployables/agent-apps/build/cart-review.html"),
];
const UNKNOWN = "is not a file this image is known to need";
const OTHER_USER = "changes the user or group it runs as";
const WRITABLE = "can be changed by user 1000";

describe("the product image without Node", () => {
  it("is fine with the files it needs", () => {
    expect(problemsOf(image)).toEqual([]);
  });

  it.each([
    ["Node", file("/usr/local/bin/node"), UNKNOWN],
    [
      "Node by another name",
      file("/bin/sleep", { content: Buffer.from(".NODE_PENDING_DEPRECATION.") }),
      "is Node or contains it",
    ],
    ["a script", data("/app/deployables/platform-api/dist/index.js"), UNKNOWN],
    ["a script beside the pages", data("/app/deployables/agent-apps/build/a.js"), UNKNOWN],
    ["a package", data("/app/node_modules/sharp/package.json"), UNKNOWN],
    ["a file that changes the user", file("/bin/sh", { mode: 0o4755 }), OTHER_USER],
    ["a file that changes the group", file("/bin/sh", { mode: 0o2755 }), OTHER_USER],
    ["a program of the user", file("/bin/sh", { uid: 1000 }), WRITABLE],
    ["a program of the user's group", file("/bin/sh", { gid: 1000, mode: 0o775 }), WRITABLE],
    ["a program of everybody", file("/bin/sh", { mode: 0o757 }), WRITABLE],
    ["a folder of the user", directory("/usr/local/bin", { uid: 1000 }), WRITABLE],
    ["a program the user cannot run", file("/bin/sh", { mode: 0o750 }), "cannot be run by user 1000"],
    ["a link", file("/bin/sh", { type: "link", mode: 0o777 }), "is a link"],
    ["a program with rights of its own", file("/bin/sh", { hasCapability: true }), "has rights of its own"],
    ["a /tmp nobody else can write", directory("/tmp"), "is not a folder everybody can write"],
  ])("refuses %s", (_name, entry, problem) => {
    const entries = [...image.filter(({ path }) => path !== entry.path), entry];
    expect(problemsOf(entries)).toEqual([`${entry.path} ${problem}`]);
  });

  it("names what is missing", () => {
    expect(problemsOf(image.filter(({ path }) => path !== "/app/lib/libvips-cpp.so"))).toEqual([
      "/app/lib/libvips-cpp.so is missing",
    ]);
  });

  it("reads an archive with short and long names", () => {
    const entry = (path, { type = "0", mode = 0o644, uid = 0, content = "" } = {}) => {
      const header = Buffer.alloc(512);
      const octal = (value, at, length) => header.write(`${value.toString(8).padStart(length, "0")}\0`, at);
      header.write(path, 0, 100);
      octal(mode, 100, 7);
      octal(uid, 108, 7);
      octal(0, 116, 7);
      octal(Buffer.byteLength(content), 124, 11);
      header.write(type, 156);
      const body = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
      body.write(content);
      return Buffer.concat([header, body]);
    };
    const long = `app/${"long/".repeat(30)}name.html`;
    const pax = (name, value) => {
      const rest = ` ${name}=${value}\n`;
      const length = Buffer.byteLength(rest);
      return `${length + String(length + 2).length}${rest}`;
    };
    const capability = "SCHILY.xattr.security.capability";
    const archive = Buffer.concat([
      entry("app/", { type: "5", mode: 0o755 }),
      entry("bin/sh", { mode: 0o4755, uid: 1000, content: "shell" }),
      entry("x", { type: "x", content: pax("mtime", "1") + pax("path", long) }),
      entry("cut", { content: "page" }),
      entry("x", { type: "x", content: pax("path", "\u00e9\nx") + pax(capability, "\u0001") }),
      entry("", { content: "named elsewhere" }),
      entry("bin/link", { type: "2" }),
      Buffer.alloc(1024),
    ]);
    expect([...entriesOf(archive)].map((one) => ({ ...one, content: one.content.toString() }))).toEqual([
      { path: "/app", type: "directory", mode: 0o755, uid: 0, gid: 0, hasCapability: false, content: "" },
      { path: "/bin/sh", type: "file", mode: 0o4755, uid: 1000, gid: 0, hasCapability: false, content: "shell" },
      { path: `/${long}`, type: "file", mode: 0o644, uid: 0, gid: 0, hasCapability: false, content: "page" },
      {
        path: "/\u00e9\nx",
        type: "file",
        mode: 0o644,
        uid: 0,
        gid: 0,
        hasCapability: true,
        content: "named elsewhere",
      },
      { path: "/bin/link", type: "link", mode: 0o644, uid: 0, gid: 0, hasCapability: false, content: "" },
    ]);
  });

  it("refuses other settings", () => {
    const settings = {
      User: "1000:1000",
      Env: ["PATH=/usr/local/bin:/bin", "NODE_ENV=production"],
      Cmd: ["/usr/local/bin/chase-sets-platform-api"],
      WorkingDir: "/app",
    };
    expect(settingProblemsOf(settings)).toEqual([]);
    expect(settingProblemsOf({ ...settings, User: "", Entrypoint: ["node"] })).toEqual([
      'User is "" and not "1000:1000"',
      'Entrypoint is ["node"] and not []',
    ]);
  });
});
