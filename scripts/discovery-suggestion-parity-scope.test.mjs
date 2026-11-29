import { describe, expect, it } from "vitest";
import { classifyChanges } from "./change-scope.mjs";
import {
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
    "domain/search-synonyms.ts",
    "read-model/queries.ts",
    "read-model/projection.ts",
    "read-model/suggestion-reader-view.ts",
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
    "scripts/check-structure/managed-postgres-client-policy.mjs",
    "scripts/check-structure/managed-postgres-client-policy.test.mjs",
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
    "docs/readme.md",
    "infrastructure/event-core-postgres/native/README.md",
    "infrastructure/event-core-postgres/native-copy/src/lib.rs",
    "scripts/check-structure/managed-postgres-client-policy.mjs.bak",
  ])("does not add the Rust step for %s", (file) => {
    expect(shouldRunDiscoverySuggestionParity(JSON.stringify([file]))).toBe(false);
  });

  it.each(["", undefined, "not JSON", "[]", "[null]"])("runs when the change set is unavailable: %s", (files) => {
    expect(shouldRunDiscoverySuggestionParity(files)).toBe(true);
  });
});
