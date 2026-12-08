import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

function chartFiles(files) {
  if (files == null) return [];
  if (!Array.isArray(files)) throw new Error();
  const normalized = files.map(({ name, data, modtime: _modtime, ...rest }) => {
    if (typeof name !== "string" || !name || (data != null && typeof data !== "string") || Object.keys(rest).length) {
      throw new Error();
    }
    return [name, data ?? ""];
  });
  if (new Set(normalized.map(([name]) => name)).size !== normalized.length) throw new Error();
  return normalized.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// Compare Helm's serialized chart, not an archive hash echoed in a receipt.
// Archive ordering and Helm 4 file times aren't chart content.
export function helmChartDigest(chart) {
  const {
    metadata,
    templates,
    files,
    values,
    lock,
    schema,
    modtime: _modtime,
    schemamodtime: _schemaModtime,
    ...rest
  } = chart;
  if (
    !record(metadata) ||
    !Array.isArray(templates) ||
    templates.length === 0 ||
    (metadata.dependencies != null && (!Array.isArray(metadata.dependencies) || metadata.dependencies.length !== 0)) ||
    Object.keys(rest).length
  )
    throw new Error();
  return sha256(
    JSON.stringify(
      canonical({
        metadata,
        templates: chartFiles(templates),
        files: chartFiles(files),
        values: values ?? {},
        lock: lock ?? null,
        schema: schema ?? null,
      }),
    ),
  );
}

const localAbsolute = (file) => typeof file === "string" && path.isAbsolute(file) && !/^(?:[\\/]{2})/u.test(file);

// The protected caller supplies an isolated, offline Helm renderer and the
// locally cached cert-manager archive. No repository lookup is ever requested.
export function createDoksLocalChartReader({ certManagerArchive, renderHelm }) {
  return async ({ reference, release, namespace, archiveSha256 }, limits) => {
    const source = reference === "jetstack/cert-manager" ? certManagerArchive : reference;
    if (!localAbsolute(source)) throw new Error();
    const file = realpathSync(source);
    if (!localAbsolute(file)) throw new Error();
    const checkArchive = () => {
      const stat = statSync(file);
      if (
        archiveSha256
          ? !stat.isFile() || stat.size > 16 * 1024 * 1024 || sha256(readFileSync(file)) !== archiveSha256
          : !stat.isDirectory()
      )
        throw new Error();
    };
    checkArchive();
    // Client-side dry-run is Helm's local chart loader with serialized chart
    // output. It must not share the live read connection or use dependencies.
    const output = await renderHelm(
      ["install", release, file, "--namespace", namespace, "--dry-run=client", "--hide-secret", "--output", "json"],
      limits,
    );
    checkArchive();
    if (typeof output !== "string" || Buffer.byteLength(output) > limits.maxBuffer) throw new Error();
    return helmChartDigest(JSON.parse(output).chart);
  };
}
