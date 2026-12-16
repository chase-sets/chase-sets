import type { PrivacyPilotEvidence } from "../domain/privacy-policy-product-truth";

// Each pilot source root and the template name the evidence spells it with.
const roots = new Map([
  ["deployables/corten-pilot/marketplace/src", "${pilotMarketplace}"],
  ["deployables/corten-pilot/admin/src", "${pilotAdmin}"],
]);
// Sources the evidence names by their full path.
const appearanceSources = new Set([
  "deployables/corten-pilot/platform/src/session.rs",
  "deployables/corten-pilot/platform/src/ui/appearance.rs",
  "deployables/corten-pilot/public/src/home.rs",
]);
// The old range alone cannot tell us which line carried its token after a move.
// Preserve the offset and width, and require an explicit anchor for new ranges.
const rangeOffsets = new Map([
  ["stripe_connect(p)", 2],
  ["const NETWORK_ONLY", 0],
]);

export function planPrivacyEvidenceRepin(
  evidence: readonly PrivacyPilotEvidence[],
  truth: string,
  control: string,
  readSource: (path: string) => string,
) {
  const errors: string[] = [];
  const changes: string[] = [];
  const edits: { start: number; end: number; replacement: string }[] = [];
  let pwaLine: number | undefined;

  for (const { ref, token } of new Set(evidence)) {
    try {
      const match = /^([^:]+):(\d+)(?:-(\d+))?$/.exec(ref);
      const root = [...roots.keys()].find((root) => ref.startsWith(root + "/"));
      if (!match || !(root || appearanceSources.has(match[1])) || ref.includes(".."))
        throw new Error("unsupported reference");
      const [, file, first, last] = match;
      const source = readSource(file).replaceAll("\r\n", "\n");
      const position = source.indexOf(token);
      if (!token || position < 0) throw new Error("missing token");
      if (position !== source.lastIndexOf(token)) throw new Error("ambiguous token (multiple occurrences)");

      const offset = last ? rangeOffsets.get(token) : 0;
      const width = last ? Number(last) - Number(first) : 0;
      if (offset === undefined || offset > width) throw new Error("unknown or invalid range anchor");
      const line = source.slice(0, position).split("\n").length - offset;
      if (line < 1 || line + width > source.split("\n").length) throw new Error("range outside source");
      if (token === ".pwa(pwa())") pwaLine = line;
      const next = last ? `${line}-${line + width}` : String(line);
      const old = ref.slice(file.length + 1);
      if (old === next) continue;

      // Locate the exact template in the original text. Applying all edits backwards
      // prevents one new line number being mistaken for a subsequent old one.
      const literal = "`" + (root ? ref.replace(root, roots.get(root)!) : ref) + "`";
      const at = truth.indexOf(literal);
      if (at < 0 || at !== truth.lastIndexOf(literal)) throw new Error("expected one evidence template");
      const end = at + literal.length - 1;
      edits.push({ start: end - old.length, end, replacement: next });
      changes.push(`${ref} -> ${next}`);
    } catch (error) {
      errors.push(`${ref} (${token}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const expectation = /(app\\\.rs:)(\d+)(?=' for binding 'cache-storage-marketplace-pwa' no longer carries)/g;
  if (pwaLine !== undefined) {
    if ([...control.matchAll(expectation)].length !== 1) errors.push("Expected one marketplace PWA negative control");
    const updated = control.replace(expectation, `$1${pwaLine}`);
    if (control !== updated) changes.push(`PWA negative control -> app.rs:${pwaLine}`);
    control = updated;
  }
  if (errors.length) throw new Error(`Cannot repin privacy evidence:\n${errors.join("\n")}`);
  for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start)) {
    truth = truth.slice(0, start) + replacement + truth.slice(end);
  }
  return { truth, control, changes };
}
