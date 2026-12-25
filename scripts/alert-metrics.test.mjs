import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Every metric an alert reads must be one something still writes. The alerts, the
// instruments and the code that records into them are all read from the repository, so
// renaming an instrument or deleting the last caller of its recorder fails here.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALERTING = "infrastructure/observability/stack/grafana/provisioning/alerting";
const COLLECTOR = "infrastructure/helm/platform/templates/observability-config.yaml";

const PROMQL_WORDS = new Set(["and", "or", "unless", "bool", "offset", "inf", "nan"]);
const CLAUSE = /\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/gu;

function metricsRead(expression) {
  const bare = expression
    .replace(/"(?:[^"\\]|\\.)*"/gu, "")
    .replace(/\{[^}]*\}|\[[^\]]*\]/gu, " ")
    .replace(CLAUSE, " ");
  const names = [...bare.matchAll(/(?<![\w.:])[a-zA-Z_:][\w:]*(?!\w|\s*\()/gu)].map(([name]) => name);
  return [...new Set(names.filter((name) => !PROMQL_WORDS.has(name.toLowerCase())))];
}

/** Every metric each provisioned rule reads from Prometheus. */
function alertReads(sources) {
  return sources.flatMap((source) =>
    (parse(source).groups ?? []).flatMap((group) =>
      group.rules.flatMap((rule) =>
        rule.data
          .filter((query) => query.datasourceUid === "Prometheus")
          .flatMap((query) => {
            const names = metricsRead(query.model.expr);
            if (names.length === 0) throw new Error(`No metric found in alert ${rule.uid}: ${query.model.expr}`);
            return names.map((metric) => ({ uid: rule.uid, metric }));
          }),
      ),
    ),
  );
}

// The collector's Prometheus exporter appends the unit to a name that does not already
// contain it, so a histogram recorded as x_ms is stored as x_ms_milliseconds_bucket.
const UNIT_WORDS = { ms: "milliseconds", s: "seconds", By: "bytes" };

function exportedNames({ name, kind, unit }) {
  let exported = name;
  if (unit && !unit.startsWith("{")) {
    const word = UNIT_WORDS[unit];
    if (!word) throw new Error(`Add the exported name of unit '${unit}' (${name}).`);
    if (!name.split("_").includes(word)) exported += `_${word}`;
  }
  return kind === "histogram" ? ["_bucket", "_sum", "_count"].map((suffix) => exported + suffix) : [exported];
}

const parsed = (path, text) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

/** Instruments created with a literal chase_sets_ name, by a function named after their kind. */
function instruments(files) {
  const found = [];
  for (const [path, text] of files) {
    if (!text.includes('"chase_sets_')) continue;
    const visit = (node) => {
      const kind = ts.isCallExpression(node)
        ? /(counter|gauge|histogram)$/iu.exec(
            (ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression).getText(),
          )?.[1]
        : undefined;
      const [name, options] = kind ? node.arguments : [];
      if (name && ts.isStringLiteral(name) && name.text.startsWith("chase_sets_")) {
        const unit =
          options && ts.isObjectLiteralExpression(options)
            ? options.properties.find((property) => property.name?.getText() === "unit")?.initializer?.text
            : undefined;
        found.push({ name: name.text, kind: kind.toLowerCase(), unit, path, node });
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed(path, text));
  }
  return found;
}

const topLevel = (node) => {
  let current = node;
  while (!ts.isSourceFile(current.parent)) current = current.parent;
  return current;
};
const declaredNames = (statement) =>
  ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.map((declaration) => declaration.name.getText())
    : statement.name
      ? [statement.name.getText()]
      : [];
const isExported = (statement) =>
  statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
const isModuleLink = (statement) =>
  ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isExportAssignment(statement);

function uses(source, name) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isIdentifier(node) &&
      node.text === name &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
      !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Whether the module runs this top-level statement itself, or something outside its tests uses what it declares. */
function reached(statement, path, files, seen = new Set()) {
  const names = declaredNames(statement);
  if (names.length === 0) return !isModuleLink(statement);
  if (seen.has(statement)) return false;
  seen.add(statement);
  const source = statement.getSourceFile();
  return names.some(
    (name) =>
      uses(source, name)
        .map(topLevel)
        .some((user) => user !== statement && !isModuleLink(user) && reached(user, path, files, seen)) ||
      (isExported(statement) &&
        [...files].some(
          ([other, text]) =>
            other !== path &&
            text.includes(name) &&
            uses(parsed(other, text), name)
              .map(topLevel)
              .some((user) => !isModuleLink(user)) &&
            uses(parsed(other, text), name)
              .map(topLevel)
              .some((user) => ts.isImportDeclaration(user)),
        )),
  );
}

const isWritten = (instrument, files) => {
  const statement = topLevel(instrument.node);
  // The statement that creates the instrument either holds it for others or records into it itself.
  return reached(statement, instrument.path, files);
};

function unwrittenReads(reads, files, outside = () => false) {
  const byExportedName = new Map();
  for (const instrument of instruments(files))
    for (const name of exportedNames(instrument)) byExportedName.set(name, instrument);
  return reads.flatMap(({ uid, metric }) => {
    if (outside(metric)) return [];
    const instrument = byExportedName.get(metric);
    if (!instrument) return [`${uid} reads ${metric}, which nothing registers`];
    return isWritten(instrument, files) ? [] : [`${uid} reads ${metric}, which nothing records`];
  });
}

function productionFiles() {
  const listed = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "infrastructure",
      "deployables",
      "bounded-contexts",
    ],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\0")
    .filter(
      (path) =>
        /\.tsx?$/u.test(path) && !/\.(test|spec|d)\.tsx?$|(^|\/)(__tests__|tests|test-support|e2e)\//u.test(path),
    );
  return new Map(
    listed.flatMap((path) => {
      try {
        return [[path, readFileSync(join(ROOT, path), "utf8")]];
      } catch (error) {
        // Deleted in the working tree but not yet committed.
        if (error.code === "ENOENT") return [];
        throw error;
      }
    }),
  );
}

/** kube-state-metrics names the cluster collector keeps. */
function keptClusterMetrics() {
  const config = readFileSync(join(ROOT, COLLECTOR), "utf8");
  const pattern = /source_labels: \[__name__\]\s+regex: "([^"]+)"\s+action: keep/u.exec(config)?.[1];
  if (!pattern) throw new Error(`No kept metric names in ${COLLECTOR}`);
  const kept = new RegExp(`^(?:${pattern})$`, "u");
  return (metric) => kept.test(metric);
}

describe("metrics alerts read", () => {
  it("are all written by code that runs, or kept from the cluster", () => {
    const directory = join(ROOT, ALERTING);
    const reads = alertReads(
      readdirSync(directory)
        .filter((file) => /\.ya?ml$/u.test(file))
        .map((file) => readFileSync(join(directory, file), "utf8")),
    );
    expect(reads).not.toEqual([]);
    expect(unwrittenReads(reads, productionFiles(), keptClusterMetrics())).toEqual([]);
  });

  it("finds every metric in an expression, and nothing else", () => {
    expect(
      metricsRead(
        'max by (env, projection) ((a_total{x=~"b|c"} + d) and (e > time() - 120)) * on (env) (max by (env) (f:g) < bool 5)',
      ),
    ).toEqual(["a_total", "d", "e", "f:g"]);
    expect(metricsRead('histogram_quantile(0.95, sum by (le) (rate(h_bucket{p="/a/:b"}[30m] offset 5m)))')).toEqual([
      "h_bucket",
    ]);
  });

  const alert = (expr) =>
    alertReads([
      JSON.stringify({
        groups: [{ rules: [{ uid: "rule", data: [{ datasourceUid: "Prometheus", model: { expr } }] }] }],
      }),
    ]);
  const recorder = (extra = "") => `
    const runs = lazyCounter("chase_sets_runs_total");
    export function observeRuns(run) { return record({ counter: runs, run }); }
    ${extra}`;

  it("catches a metric whose recorder has no caller", () => {
    const reads = alert("sum(rate(chase_sets_runs_total[5m]))");
    const verdict = (...files) => unwrittenReads(reads, new Map(files.map((text, index) => [`${index}.ts`, text])));
    const dead = ["rule reads chase_sets_runs_total, which nothing records"];
    expect(verdict(recorder())).toEqual(dead);
    expect(verdict(recorder(), 'export { observeRuns } from "./0";')).toEqual(dead);
    expect(verdict(recorder(), 'import { observeRuns } from "./0";')).toEqual(dead);
    expect(verdict(recorder("function unused() { observeRuns(1); }"))).toEqual(dead);
    expect(verdict(recorder(), 'import { observeRuns } from "./0"; observeRuns(1);')).toEqual([]);
    expect(verdict(recorder("observeRuns(1);"))).toEqual([]);
    expect(verdict("export const other = 1;")).toEqual(["rule reads chase_sets_runs_total, which nothing registers"]);
  });

  it("compares the name the collector stores, not the one the code registers", () => {
    const files = new Map([
      ["0.ts", 'const wait = lazyHistogram("chase_sets_wait_ms", { unit: "ms" }); wait.record(1);'],
    ]);
    expect(unwrittenReads(alert("rate(chase_sets_wait_ms_bucket[5m])"), files)).toHaveLength(1);
    expect(unwrittenReads(alert("rate(chase_sets_wait_ms_milliseconds_bucket[5m])"), files)).toEqual([]);
  });
});
