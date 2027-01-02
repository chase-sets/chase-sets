import { describe, expect, it } from "vitest";
import { classifyChanges } from "./change-scope.mjs";
import {
  shouldRunDiscoverySuggestionImage,
  shouldRunDiscoverySuggestionParity,
  touchesDiscoverySuggestionParity,
} from "./lib/discovery-suggestion-parity-scope.mjs";

const search = "bounded-contexts/discovery/features/search/";

describe("Discovery suggestion parity scope", () => {
  it.each([
    "read-model/suggestion-backend/Cargo.toml",
    "read-model/suggestion-backend/Cargo.lock",
    "read-model/suggestion-backend/rust-toolchain.toml",
    "read-model/suggestion-backend/.cargo/config.toml",
    "read-model/suggestion-backend/src/lib.rs",
    "read-model/suggestion-backend/examples/suggestion_parity.rs",
    "read-model/suggestion-backend/examples/native_suggestion_parity.rs",
    "read-model/native-suggestion-parity.test-support.ts",
    "read-model/native-suggestion-probe.test-support.ts",
    "read-model/.cargo/config.toml",
    "api/route.ts",
    "api/runtime.ts",
    "domain/normalization.ts",
    "domain/protected-search-tokens.ts",
    "domain/query-vocabulary-policy.ts",
    "domain/query-vocabulary-default.json",
    "domain/query-vocabulary-parity.fixture.json",
    "domain/search-synonyms.ts",
    "read-model/queries.ts",
    "read-model/projection.ts",
    "read-model/suggestion-reader-view.ts",
    "read-model/suggestion-vocabulary-reader-view.ts",
    "read-model/suggestion-vocabulary-reader-view.test-support.ts",
    "read-model/queries.db.test.ts",
    "read-model/schema.ts",
    "read-model/suggestions.ts",
    "read-model/suggestion-parity.fixture.json",
    "read-model/suggestion-parity.test-support.ts",
  ])("enrolls %s in the required DB job and its Rust step", (file) => {
    const changedFiles = [search + file];
    expect(touchesDiscoverySuggestionParity(changedFiles)).toBe(true);
    expect(shouldRunDiscoverySuggestionParity(JSON.stringify(changedFiles))).toBe(true);
    const scope = classifyChanges({ changedFiles });
    expect(scope.dbTestsRequired).toBe(true);
    expect(scope.affectedWorkspaces).toContain("@chase-sets/discovery");
  });

  it.each([
    "rust-toolchain.toml",
    ".cargo/config.toml",
    "Cargo.toml",
    "bounded-contexts/discovery/Cargo.lock",
    "bounded-contexts/discovery/rust-toolchain",
    "bounded-contexts/discovery/package.json",
    "bounded-contexts/discovery/tests/vitest.config.mjs",
    "bounded-contexts/discovery/tests/test-support/vitest-setup.ts",
    "bounded-contexts/discovery/support/runtime-support/services.ts",
    "bounded-contexts/discovery/support/item-support/route.ts",
    "bounded-contexts/discovery/support/client-support/contracts.ts",
    ".github/workflows/platform-pr.yml",
    "scripts/lib/discovery-suggestion-parity-scope.mjs",
    "infrastructure/bounded-context-runtime/test-support.ts",
    "vitest.shared.mjs",
    "pnpm-lock.yaml",
    "infrastructure/.cargo/config.toml",
    "infrastructure/event-core-postgres/rust-toolchain.toml",
    "infrastructure/event-core-postgres/native/Cargo.toml",
    "infrastructure/event-core-postgres/native/Cargo.lock",
    "infrastructure/event-core-postgres/native/src/lib.rs",
    "infrastructure/event-core-postgres/native/.cargo/config.toml",
    "infrastructure/event-core-postgres/native/rust-toolchain",
    "infrastructure/event-core-postgres/managed-postgres-tls.test-support.ts",
    "infrastructure/event-core-postgres/pool.ts",
    "infrastructure/event-core-postgres/package.json",
    "infrastructure/platform-policy/queries.ts",
    "infrastructure/platform-policy/cache.ts",
    "infrastructure/platform-policy/resolver.ts",
    "infrastructure/platform-policy/schema.ts",
    "deployables/corten-pilot/discovery-api/src/lib.rs",
    "deployables/corten-pilot/discovery-api/src/main.rs",
    "deployables/corten-pilot/discovery-api/examples/corten_suggestion_parity.rs",
    "deployables/corten-pilot/discovery-api/Cargo.toml",
    "deployables/corten-pilot/platform/src/telemetry.rs",
    "deployables/corten-pilot/platform/src/lib.rs",
    "deployables/corten-pilot/platform/src/api.rs",
    "deployables/corten-pilot/platform/Cargo.toml",
    "deployables/corten-pilot/Cargo.toml",
    "deployables/corten-pilot/Cargo.lock",
    "deployables/corten-pilot/rust-toolchain.toml",
    "deployables/corten-pilot/.cargo/config.toml",
  ])("also enrolls external inputs and runner wiring: %s", (file) => {
    expect(shouldRunDiscoverySuggestionParity(JSON.stringify([file]))).toBe(true);
    expect(classifyChanges({ changedFiles: [file] }).dbTestsRequired).toBe(true);
  });

  it.each([
    search + "read-model/suggestion-backend/README.md",
    search + "read-model/suggestion-backend-copy/src/lib.rs",
    search + "suggestion-backend/src/lib.rs",
    search + "read-model/suggestions.ts.bak",
    "bounded-contexts/discovery/context.json",
    "deployables/corten-pilot/marketplace/src/search.rs",
    "deployables/corten-pilot/discovery-api/README.md",
    "deployables/corten-pilot/discovery-api-copy/src/lib.rs",
    "docs/readme.md",
    "infrastructure/event-core-postgres/native/README.md",
    "infrastructure/event-core-postgres/native-copy/src/lib.rs",
    "infrastructure/observability/index.ts",
    "scripts/check-structure/managed-postgres-client-policy.mjs",
  ])("does not add the Rust step for %s", (file) => {
    expect(shouldRunDiscoverySuggestionParity(JSON.stringify([file]))).toBe(false);
  });

  it.each(["", undefined, "not JSON", "[]", "[null]"])("runs when the change set is unavailable: %s", (files) => {
    expect(shouldRunDiscoverySuggestionParity(files)).toBe(true);
  });
});

describe("Discovery suggestion packaged parity scope", () => {
  it.each([
    "Dockerfile.corten-discovery-api",
    "Dockerfile.corten-discovery-api.dockerignore",
    ".github/workflows/platform-pr.yml",
    "scripts/lib/discovery-suggestion-parity-scope.mjs",
    search + "domain/query-vocabulary-default.json",
    search + "read-model/suggestion-backend/src/postgres.rs",
    search + "read-model/suggestion-backend/src/unicode17.rs",
    search + "read-model/suggestion-backend/Cargo.toml",
    "infrastructure/event-core-postgres/native/src/lib.rs",
    "infrastructure/event-core-postgres/native/Cargo.toml",
    "infrastructure/observability/native/src/lib.rs",
    "infrastructure/observability/native/Cargo.toml",
    "deployables/corten-pilot/discovery-api/src/main.rs",
    "deployables/corten-pilot/platform/src/api.rs",
    "deployables/corten-pilot/admin/Cargo.toml",
    "deployables/corten-pilot/Cargo.lock",
  ])("builds and exercises the package on %s", (file) => {
    const files = [file];
    expect(shouldRunDiscoverySuggestionImage(JSON.stringify(files))).toBe(true);
    expect(touchesDiscoverySuggestionParity(files)).toBe(true);
    expect(classifyChanges({ changedFiles: files }).dbTestsRequired).toBe(true);
  });

  it.each([
    "Dockerfile",
    "Dockerfile.corten-marketplace",
    "Dockerfile.corten-app",
    search + "api/route.ts",
    search + "read-model/queries.db.test.ts",
    search + "read-model/suggestion-backend/examples/native_suggestion_parity.rs",
    "deployables/corten-pilot/admin/src/main.rs",
  ])("does not add the image build for %s", (file) => {
    expect(shouldRunDiscoverySuggestionImage(JSON.stringify([file]))).toBe(false);
  });

  it.each(["", undefined, "not JSON", "[]", "[null]"])("builds when the change set is unavailable: %s", (files) => {
    expect(shouldRunDiscoverySuggestionImage(files)).toBe(true);
  });

  it("runs for the root's Cargo files only when its own crates are built from something that moved", () => {
    const lock = (serde, regex) =>
      `[[package]]\nname = "chase-sets-discovery-suggestions"\nversion = "0.1.0"\ndependencies = ["chase-sets-managed-postgres"]\n
[[package]]\nname = "chase-sets-managed-postgres"\nversion = "0.1.0"\ndependencies = ["serde"]\n
[[package]]\nname = "other"\nversion = "0.1.0"\ndependencies = ["regex"]\n
[[package]]\nname = "regex"\nversion = "${regex}"\n
[[package]]\nname = "serde"\nversion = "${serde}"\n`;
    const runs = (file, before, after) => {
      const texts = { before: () => before, after: () => after };
      const runsHere = shouldRunDiscoverySuggestionParity(JSON.stringify([file]), texts);
      expect(classifyChanges({ changedFiles: [file], texts }).dbTestsRequired).toBe(runsHere);
      return runsHere;
    };
    expect(runs("Cargo.lock", lock("1.0.0", "1.0.0"), lock("1.0.0", "1.0.1"))).toBe(false);
    expect(runs("Cargo.lock", lock("1.0.0", "1.0.0"), lock("1.0.1", "1.0.0"))).toBe(true);
    expect(runs("Cargo.lock", undefined, lock("1.0.0", "1.0.0"))).toBe(true);
    const manifest = (members) => `[workspace]\nresolver = "3"\nmembers = ${JSON.stringify(members)}\n`;
    expect(runs("Cargo.toml", manifest(["a"]), manifest(["a", "b"]))).toBe(false);
    expect(runs("Cargo.toml", manifest(["a"]), manifest(["a"]).replace("3", "2"))).toBe(true);
  });
});
