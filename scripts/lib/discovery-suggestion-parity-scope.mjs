import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const search = "bounded-contexts/discovery/features/search/";
const patterns = [
  /^read-model\/suggestion-backend\/(?!.*\.md$)/,
  /^api\/(?:route(?:\.test)?|runtime)\.ts$/,
  /^domain\/(?:normalization|protected-search-tokens|query-vocabulary-policy|search-synonyms)\.ts$/,
  /^read-model\/(?:projection|queries(?:\.db\.test)?|schema|suggestion-reader-view|suggestions(?:\.test)?)\.ts$/,
  /^read-model\/suggestion-parity\.(?:fixture\.json|test-support\.ts)$/,
  /^read-model\/native-suggestion-(?:parity|probe)\.test-support\.ts$/,
];
const support =
  /^bounded-contexts\/discovery\/support\/(?:client-support\/contracts|item-support\/route|runtime-support\/services)\.ts$/;
const cargoConfiguration =
  /^(?:bounded-contexts\/(?:discovery\/(?:features\/(?:search\/(?:read-model\/)?)?)?)?)?(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/;
const discoveryTestConfiguration =
  /^bounded-contexts\/discovery\/(?:package\.json|tests\/(?:vitest\.config\.mjs|test-support\/vitest-setup\.ts))$/;
const nativeInputs = [
  /^infrastructure\/event-core-postgres\/native\/(?!.*\.md$)/,
  /^infrastructure\/(?:event-core-postgres\/)?(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/,
  /^infrastructure\/event-core-postgres\/(?:managed-postgres-tls\.test-support(?:\.test)?\.ts|pool\.ts|package\.json)$/,
  /^scripts\/check-structure\/managed-postgres-client-policy(?:\.test)?\.mjs$/,
];

export function touchesDiscoverySuggestionParity(files) {
  return files.some(
    (file) =>
      file === ".github/workflows/platform-pr.yml" ||
      file === "scripts/lib/discovery-suggestion-parity-scope.mjs" ||
      file === "infrastructure/bounded-context-runtime/test-support.ts" ||
      file === "vitest.shared.mjs" ||
      file === "pnpm-lock.yaml" ||
      support.test(file) ||
      cargoConfiguration.test(file) ||
      discoveryTestConfiguration.test(file) ||
      nativeInputs.some((pattern) => pattern.test(file)) ||
      (file.startsWith(search) && patterns.some((pattern) => pattern.test(file.slice(search.length)))),
  );
}

export function shouldRunDiscoverySuggestionParity(changedFilesJson) {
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
    touchesDiscoverySuggestionParity(files)
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(shouldRunDiscoverySuggestionParity(process.env.CHANGED_FILES_JSON));
}
