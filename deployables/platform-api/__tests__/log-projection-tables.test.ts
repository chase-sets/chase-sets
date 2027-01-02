import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { logTablesInRelease } from "../src/log-projection-tables";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const setting = (file: string) =>
  /^ {2}platform-bootstrap:\n(?: {3,}.*\n)*? +CHASE_SETS_LOG_PROJECTION_TABLES: "(\w+)"$/mu.exec(
    read(`infrastructure/helm/platform/${file}`),
  )?.[1];

describe("the unlogged tables in a release", () => {
  // native/src/release_bootstrap.rs asks the same of the native bootstrap.
  it("are logged in staging and previews, and only counted in production", () => {
    const logs = { beginUntil: 181_000, endAt: 541_000 };
    expect(logTablesInRelease(setting("values.staging.yaml"), 1_000)).toEqual(logs);
    expect(logTablesInRelease(setting("values.preview.yaml"), 1_000)).toEqual(logs);
    expect(setting("values.production.yaml")).toBe("false");
    expect(logTablesInRelease(setting("values.production.yaml"), 1_000)).toBe("count");
    expect(logTablesInRelease(undefined, 1_000)).toBe("count");
  });

  it("get as long from the native bootstrap", () => {
    const native = read("infrastructure/bounded-context-runtime/native-schema-bootstrap/src/lib.rs");
    const [, begin, end] =
      /IN_A_RELEASE: Self = Self \{\s+begin_within: Duration::from_secs\((\d+)\),\s+end_after: Duration::from_secs\((\d+)\)/u.exec(
        native,
      )!;
    expect(logTablesInRelease("true", 0)).toEqual({ beginUntil: Number(begin) * 1_000, endAt: Number(end) * 1_000 });
  });
});
