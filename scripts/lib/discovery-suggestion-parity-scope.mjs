import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { changedFileTexts, sharedCargoFilesReach } from "./native-crate-test-scope.mjs";

const search = "bounded-contexts/discovery/features/search/";
const patterns = [
  /^read-model\/suggestion-backend\/(?!.*\.md$)/,
  /^api\/(?:route(?:\.test)?|runtime)\.ts$/,
  /^domain\/(?:normalization|protected-search-tokens|query-vocabulary-policy|search-synonyms)\.ts$/,
  /^domain\/query-vocabulary-(?:default|parity\.fixture)\.json$/,
  /^read-model\/(?:projection|queries(?:\.db\.test)?|schema|suggestion-reader-view|suggestions(?:\.test)?)\.ts$/,
  /^read-model\/suggestion-parity\.(?:fixture\.json|test-support\.ts)$/,
  /^read-model\/native-suggestion-(?:parity|probe)\.test-support\.ts$/,
  /^read-model\/suggestion-vocabulary-reader-view(?:\.test-support)?\.ts$/,
];
const support =
  /^bounded-contexts\/discovery\/support\/(?:client-support\/contracts|item-support\/route|runtime-support\/services)\.ts$/;
const cargoConfiguration =
  /^(?:bounded-contexts\/(?:discovery\/(?:features\/(?:search\/(?:read-model\/)?)?)?)?)?(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/;
// The root's Cargo files hold the versions of every crate under bounded-contexts/ and infrastructure/. They count only
// when something moved that these two are built from, which are all this check builds outside the pilot.
const sharedCargoFiles = new Set(["Cargo.toml", "Cargo.lock"]);
const parityCrates = ["chase-sets-discovery-suggestions", "chase-sets-managed-postgres"];
const discoveryTestConfiguration =
  /^bounded-contexts\/discovery\/(?:package\.json|tests\/(?:vitest\.config\.mjs|test-support\/vitest-setup\.ts))$/;
const cortenServingInputs = [
  /^deployables\/corten-pilot\/discovery-api\/(?!.*\.md$)/,
  /^deployables\/corten-pilot\/(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/,
  /^deployables\/corten-pilot\/platform\/(?:Cargo\.toml|src\/.*\.rs)$/,
  /^deployables\/corten-pilot\/(?:admin|marketplace|public)\/Cargo\.toml$/,
  /^infrastructure\/observability\/native\/(?:Cargo\.toml|src\/.*\.rs)$/,
];
const nativeInputs = [
  /^infrastructure\/event-core-postgres\/native\/(?!.*\.md$)/,
  /^infrastructure\/(?:event-core-postgres\/)?(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/,
  /^infrastructure\/event-core-postgres\/(?:managed-postgres-tls\.test-support(?:\.test)?\.ts|pool\.ts|package\.json)$/,
  /^infrastructure\/platform-policy\/(?:cache|queries|resolver|schema)\.ts$/,
];

const imageRecipes = new Set(["Dockerfile.corten-discovery-api", "Dockerfile.corten-discovery-api.dockerignore"]);

export function touchesDiscoverySuggestionImage(files) {
  return files.some(
    (file) =>
      imageRecipes.has(file) ||
      file === ".github/workflows/platform-pr.yml" ||
      file === "scripts/lib/discovery-suggestion-parity-scope.mjs" ||
      file === search + "domain/query-vocabulary-default.json" ||
      /^(?:bounded-contexts\/discovery\/features\/search\/read-model\/suggestion-backend|infrastructure\/event-core-postgres\/native)\/(?:Cargo\.(?:toml|lock)|src\/.*\.rs)$/.test(
        file,
      ) ||
      cortenServingInputs.some((pattern) => pattern.test(file)),
  );
}

export function touchesDiscoverySuggestionParity(files, texts) {
  return (
    touchesDiscoverySuggestionImage(files) ||
    sharedCargoFilesReach(parityCrates, files, texts) ||
    files.some(
      (file) =>
        file === "infrastructure/bounded-context-runtime/test-support.ts" ||
        file === "vitest.shared.mjs" ||
        file === "pnpm-lock.yaml" ||
        support.test(file) ||
        (cargoConfiguration.test(file) && !sharedCargoFiles.has(file)) ||
        discoveryTestConfiguration.test(file) ||
        nativeInputs.some((pattern) => pattern.test(file)) ||
        (file.startsWith(search) && patterns.some((pattern) => pattern.test(file.slice(search.length)))),
    )
  );
}

function selected(changedFilesJson, matches) {
  let files;
  try {
    files = JSON.parse(changedFilesJson);
  } catch {
    return true;
  }
  // The existing scope producer sends an empty list when derivation was unavailable.
  return (
    !Array.isArray(files) ||
    files.length === 0 ||
    files.some((file) => typeof file !== "string" || !file) ||
    matches(files)
  );
}

export function shouldRunDiscoverySuggestionParity(changedFilesJson, texts) {
  return selected(changedFilesJson, (files) => touchesDiscoverySuggestionParity(files, texts));
}

export function shouldRunDiscoverySuggestionImage(changedFilesJson) {
  return selected(changedFilesJson, touchesDiscoverySuggestionImage);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--image")) {
    throw new Error("Expected no arguments or --image.");
  }
  const select = args.length === 1 ? shouldRunDiscoverySuggestionImage : shouldRunDiscoverySuggestionParity;
  console.log(select(process.env.CHANGED_FILES_JSON, changedFileTexts(process.env.CHANGED_FILES_BASE)));
}
