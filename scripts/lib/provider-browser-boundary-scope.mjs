import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Everything the installed provider browser boundary controls execute or are built from: the
// boundary and its callers, the installer supervisor, the shared helpers they import, the
// toolchain and Playwright pins, and the workflow that runs them.
const inputs = [
  /^scripts\/provider-object-disposition\/(?!.*\.md$)/,
  /^scripts\/provider-browser-install-/,
  /^scripts\/lib\/(?:git-listing|heavy-slot|heavy-slot-script-battery|process|provider-browser-boundary-scope|repo|script-battery-temp-census|tracked-checkout-write-guard)\.mjs$/,
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|vitest\.shared\.mjs|vitest\.scripts\.config\.mjs)$/,
  /^\.github\/actions\/setup-pnpm-workspace\//,
  /^\.github\/workflows\/platform-pr\.yml$/,
];

export function touchesProviderBrowserBoundary(files) {
  return files.some((file) => inputs.some((pattern) => pattern.test(file)));
}

// An unknown or empty change list runs the controls.
export function shouldRunProviderBrowserBoundary(changedFilesJson) {
  let files;
  try {
    files = JSON.parse(changedFilesJson);
  } catch {
    return true;
  }
  return (
    !Array.isArray(files) ||
    files.length === 0 ||
    files.some((file) => typeof file !== "string" || !file) ||
    touchesProviderBrowserBoundary(files)
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) throw new Error("Expected no arguments.");
  console.log(shouldRunProviderBrowserBoundary(process.env.CHANGED_FILES_JSON));
}
