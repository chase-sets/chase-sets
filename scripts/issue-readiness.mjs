import { readFile } from "node:fs/promises";
import process from "node:process";
import { classified } from "./backlog-classify.mjs";
import { canonicalLabelNames, ENABLED_NATIVE_ISSUE_TYPES } from "./label-registry.mjs";
import { isExecutableOutcome, readOutcomePolicy } from "./milestone-policy.mjs";

export const PROSPECTIVE_ISSUE_READINESS_RUN_SCHEMA_VERSION = "prospective-issue-readiness-run/v1";

export const ISSUE_READINESS_RULES = Object.freeze([
  Object.freeze({ id: "ready-00-placed-classified", standardItem: 0 }),
  Object.freeze({ id: "ready-00-dependencies-resolved", standardItem: 0 }),
  Object.freeze({ id: "ready-01-repo-evidence", standardItem: 1 }),
  Object.freeze({ id: "ready-02-explicit-non-goal", standardItem: 2 }),
  Object.freeze({ id: "ready-03-acceptance-evidence", standardItem: 3 }),
  Object.freeze({ id: "ready-04-runnable-verification", standardItem: 4 }),
  Object.freeze({ id: "ready-05-footprint-operators", standardItem: 5 }),
  Object.freeze({ id: "ready-06-decisions-resolved", standardItem: 6 }),
  Object.freeze({ id: "ready-07-terms-declared", standardItem: 7 }),
  Object.freeze({ id: "ready-08-authority-probe-timed", standardItem: 8 }),
  Object.freeze({ id: "ready-09-review-packet", standardItem: 9 }),
]);

// Controller-tree paths belong to chase-sets/chase-sets-controller: an issue
// whose footprint changes them is filed there (docs/contributing/backlog-model.md,
// Repository routing). These mirror that repository's tracked roots and its
// force-added top-level .orchestrator source files; every other .orchestrator
// path is machine-local output and stays allowed.
export const CONTROLLER_TREE_PATHS = Object.freeze({
  directories: Object.freeze([
    ".orchestrator/contracts/",
    ".orchestrator/controller-skills/",
    ".orchestrator/fixtures/",
  ]),
  topLevelSuffixes: Object.freeze([
    ".ps1",
    ".psm1",
    ".psd1",
    ".mjs",
    ".cjs",
    ".js",
    ".cs",
    ".py",
    ".sh",
    ".vbs",
    ".schema.json",
    ".fixture.json",
  ]),
  topLevelExclusions: Object.freeze(["with-secrets.ps1"]),
  rootFiles: Object.freeze(["bootstrap-container.ps1", "UPDATE_MAIN_FROM_ORIGIN.ps1"]),
});

function isControllerTreePath(candidate) {
  const path = candidate.replace(/^\.\//, "");
  if (CONTROLLER_TREE_PATHS.rootFiles.includes(path)) return true;
  if (CONTROLLER_TREE_PATHS.directories.some((directory) => path.startsWith(directory))) return true;
  const topLevel = /^\.orchestrator\/([^/]+)$/.exec(path);
  return (
    topLevel !== null &&
    !CONTROLLER_TREE_PATHS.topLevelExclusions.includes(topLevel[1]) &&
    CONTROLLER_TREE_PATHS.topLevelSuffixes.some((suffix) => topLevel[1].endsWith(suffix))
  );
}

export function controllerTreeFootprintPaths(footprint) {
  const withoutCallers = footprint.replace(/\bCallers?\s*:[^\n]*/gi, "");
  const tokens = withoutCallers.split(/[\s,;()]+/).map((token) => token.replace(/^[`'"]+|[`'".:]+$/g, ""));
  return [...new Set(tokens.filter((token) => token !== "" && isControllerTreePath(token)))].sort();
}

const NO_RESPONSE = "_no response_";
const NON_RUNNABLE_LABELS = new Set(
  canonicalLabelNames("status").filter((label) => /status:(?:needs-replan|tracking-only)$/.test(label)),
);
const REQUIRED_FIELDS = Object.freeze([
  "Context",
  "Scope fence",
  "Decisions already made",
  "Acceptance criteria",
  "Verification plan",
  "Footprint & chain",
  "Operator actions",
  "Glossary impact",
  "External authority probe & evidence timing",
  "Review packet seed",
  "Tier + routing hint",
]);
const RULE_BY_ID = new Map(ISSUE_READINESS_RULES.map((rule) => [rule.id, rule]));
const COMMAND_PREFIX = /^(?:pnpm|npm|npx|node|gh|git|pwsh|powershell|docker|kubectl|helm|terraform|curl)\b/i;
const REPO_POINTER =
  /(?:\.github|\.agents|\.claude|bounded-contexts|contracts|deployables|docs|infrastructure|packages|scripts)\/[\w./*-]+|(?:[\w.-]+\/)+[\w.*-]+\.(?:mjs|cjs|js|ts|tsx|json|ya?ml|md)/g;

class IssueReadinessBoundaryError extends Error {}

function fail(code) {
  throw new IssueReadinessBoundaryError(code);
}

function normalizeField(value) {
  const trimmed = String(value ?? "").trim();
  return !trimmed || trimmed.toLowerCase() === NO_RESPONSE ? "" : trimmed;
}

export function scanIssueFormStructure(text) {
  const known = new Set(REQUIRED_FIELDS);
  const acceptedLabels = new Set();
  const lines = [];
  const headings = [];
  const reasonCodes = [];
  let fence = null;
  let codeUnitOffset = 0;
  let byteOffset = 0;
  const sourceLines = text.split(/\r?\n/);

  for (const [index, line] of sourceLines.entries()) {
    const startOffset = byteOffset;
    const endOffset = startOffset + Buffer.byteLength(line, "utf8");
    const separatorOffset = codeUnitOffset + line.length;
    const separatorLength = text.startsWith("\r\n", separatorOffset) ? 2 : text[separatorOffset] === "\n" ? 1 : 0;
    codeUnitOffset = separatorOffset + separatorLength;
    byteOffset = endOffset + separatorLength;

    let enteringFence = null;
    let leavingFence = null;
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const token = fenceMatch[1];
      if (fence === null) {
        fence = { marker: token[0], length: token.length };
        enteringFence = { ...fence };
      } else if (fence.marker === token[0] && token.length >= fence.length) {
        leavingFence = { ...fence };
        fence = null;
      }
    } else if (fence === null) {
      const heading = line.match(/^(#{2,3})\s+(.+?)\s*$/);
      if (heading) {
        const label = heading[2];
        if (!(heading[1].length === 3 && label === "Don't-rebuild pointers")) {
          const accepted = known.has(label);
          headings.push({ label, lineIndex: index, startOffset, endOffset, accepted });
          if (accepted) {
            if (acceptedLabels.has(label)) {
              reasonCodes.push(`FORM_FIELD_DUPLICATE:${label}`);
            } else {
              acceptedLabels.add(label);
            }
          }
        }
      }
    }

    lines.push({ index, startOffset, endOffset, enteringFence, leavingFence });
  }

  if (fence !== null) reasonCodes.push("FORM_FENCE_UNCLOSED");
  return {
    lines,
    headings,
    terminalFence: fence === null ? null : { ...fence },
    reasonCodes,
  };
}

export function parseIssueFormBody(body) {
  if (typeof body !== "string") {
    return { status: "malformed", fields: {}, reasonCodes: ["FORM_BODY_INVALID"] };
  }
  const structure = scanIssueFormStructure(body);
  const sourceLines = body.split(/\r?\n/);
  const headingByLine = new Map(structure.headings.map((heading) => [heading.lineIndex, heading]));
  const acceptedLabels = new Set();
  const fields = {};
  let current = null;

  for (const line of structure.lines) {
    const heading = headingByLine.get(line.index);
    if (heading) {
      current = null;
      if (heading.accepted && !acceptedLabels.has(heading.label)) {
        acceptedLabels.add(heading.label);
        fields[heading.label] = [];
        current = heading.label;
      }
    } else if (current) {
      fields[current].push(sourceLines[line.index]);
    }
  }

  const normalized = Object.fromEntries(
    REQUIRED_FIELDS.map((field) => [field, normalizeField(fields[field]?.join("\n") ?? "")]),
  );
  return {
    status: structure.reasonCodes.length > 0 ? "malformed" : "ok",
    fields: normalized,
    reasonCodes: structure.reasonCodes,
  };
}

function rule(id, passed, reasonCodes) {
  if (!RULE_BY_ID.has(id)) throw new Error(`Unknown readiness rule ${id}`);
  return {
    id,
    status: passed ? "pass" : "fail",
    reasonCodes: passed ? [] : reasonCodes,
  };
}

function unknownRules(reasonCodes) {
  return ISSUE_READINESS_RULES.map(({ id }) => ({
    id,
    status: "unknown",
    reasonCodes,
  }));
}

function evidencePointers(value) {
  const pointers = new Set();
  for (const match of value.matchAll(REPO_POINTER)) pointers.add(match[0]);
  for (const match of value.matchAll(/(?:^|[^\w])#(\d{2,})\b/g)) pointers.add(`#${match[1]}`);
  for (const match of value.matchAll(/`([A-Za-z_$][\w$]*(?:\(\))?)`/g)) pointers.add(match[1]);
  return pointers;
}

function hasExplicitNonGoal(value) {
  const marker = value.match(/\b(?:non-goals?|out of scope)\b\s*:?\s*/i);
  if (!marker) return false;
  const remainder = value
    .slice((marker.index ?? 0) + marker[0].length)
    .replace(/[*_#-]/g, "")
    .trim();
  return remainder.length >= 5;
}

function listEntries(value) {
  const entries = [];
  let current = null;
  for (const line of value.split(/\r?\n/)) {
    const item = line.match(/^\s*(?:[-*]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)(.+)$/);
    if (item) {
      current = item[1];
      entries.push(current);
    } else if (current && line.trim()) {
      entries[entries.length - 1] += ` ${line.trim()}`;
    }
  }
  return entries;
}

export function acceptanceEvidenceDiagnostic(entry, index) {
  const match = entry.match(/\bEvidence\s*:\s*(.+)$/i);
  if (!match) return { index, status: "fail", reasonCode: "EVIDENCE_MARKER_MISSING" };
  const evidence = match[1].trim();
  if (evidence.length < 8) return { index, status: "fail", reasonCode: "EVIDENCE_TOO_SHORT" };
  const recognized =
    /`[^`\n]{3,}`/.test(evidence) ||
    /https:\/\/github\.com\/\S+/.test(evidence) ||
    evidencePointers(evidence).size > 0 ||
    /\b(?:named test|test named|screenshot of|captured probe|verifier|ops check|workflow run)\b.{3,}/i.test(evidence);
  return recognized
    ? { index, status: "pass", reasonCode: null }
    : { index, status: "fail", reasonCode: "EVIDENCE_POINTER_UNRECOGNIZED" };
}

function runnableCommands(value) {
  const commands = [];
  let fence = false;
  for (const line of value.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (fence && COMMAND_PREFIX.test(trimmed)) commands.push(trimmed);
    const standalone = trimmed.match(/^(?:[-*]\s+)?`([^`]+)`$/);
    if (standalone && COMMAND_PREFIX.test(standalone[1])) commands.push(standalone[1]);
  }
  return commands.filter((command) => !/[<>]|\.\.\.|(?:TODO|TBD)/i.test(command));
}

function exactNone(value, explicitForm) {
  const normalized = value.trim();
  return /^none\.?$/i.test(normalized) || normalized === explicitForm;
}

function fastReviewNotApplicable(value) {
  return /^not applicable\s*[—-]\s*fast path\.?$/i.test(value.trim());
}

function tier(value) {
  const match = value.trim().match(/^(fast|full)\s+path\s*;\s*(presentation|system)\.?$/i);
  return match ? { path: match[1].toLowerCase(), routing: match[2].toLowerCase() } : null;
}

function authorityProbeComplete(value) {
  if (exactNone(value, "none — no acceptance criterion depends on an external authority.")) return true;
  const plain = value.replace(/`([^`\n]*)`/g, "$1");
  const evidence =
    /https:\/\/\S+|\b(?:captured|fixture|artifact|probe output|workflow run)\b|\b[\w.-]+\.(?:json|ya?ml|md|txt|log|csv)\b/i.test(
      plain,
    ) ||
    plain.match(REPO_POINTER) !== null ||
    /(?:^|[^\w])#\d{2,}\b/.test(plain);
  const timing =
    /\b(?:before|during|after|at|when)\b.{0,80}\b(?:dispatch|queue|merge|run|request|event|webhook|lifecycle|implementation|acceptance)\b/i.test(
      value,
    );
  return evidence && timing;
}

function reviewPacketComplete(value) {
  return (
    /\binvariants?\b/i.test(value) &&
    /\b(?:failure modes?|risks?|false[- ](?:ready|positive|negative))\b/i.test(value) &&
    /\b(?:evidence|artifact|probe|fixture)\b/i.test(value)
  );
}

function evaluateRules(metadata, fields, verificationCommands, acceptanceDiagnostics) {
  const { labels } = metadata;
  const dependencies = metadata.dependencies.filter((dependency) => dependency.state === "open");
  const issueTypeName = metadata.issueType?.name ?? null;
  const familyFailures = [];
  for (const family of ["priority", "area", "kind"]) {
    const allowed = new Set(canonicalLabelNames(family));
    const members = labels.filter((label) => allowed.has(label));
    if (members.length !== 1) familyFailures.push(`LABEL_FAMILY_${family.toUpperCase()}_COUNT`);
  }
  const classificationInput = {
    number: metadata.number,
    state: metadata.state,
    labels,
    issueTypeName,
    milestoneTitle: metadata.milestone?.title ?? null,
    milestoneDescription: metadata.milestone?.description ?? null,
    milestoneNumber: metadata.milestone?.number ?? null,
    milestoneState: metadata.milestone?.state ?? null,
    blockedByCount: dependencies.length,
    hasParent: metadata.parentNumber !== null,
  };
  const classificationFailures = [...familyFailures];
  if (!classified(classificationInput)) classificationFailures.push("ISSUE_NOT_CLASSIFIED");
  if (
    issueTypeName === null ||
    !ENABLED_NATIVE_ISSUE_TYPES.includes(issueTypeName) ||
    metadata.issueType?.isEnabled !== true
  ) {
    classificationFailures.push("ISSUE_TYPE_NOT_DISPATCHABLE");
  }
  const outcomePolicy = readOutcomePolicy(metadata.milestone);
  if (outcomePolicy === null) classificationFailures.push("MILESTONE_NOT_OUTCOME");
  if (outcomePolicy?.status === "candidate") classificationFailures.push("MILESTONE_CANDIDATE");
  if (metadata.milestone && !isExecutableOutcome(metadata.milestone)) {
    classificationFailures.push("MILESTONE_NOT_EXECUTABLE");
  }
  if (metadata.milestone?.state !== "open") classificationFailures.push("MILESTONE_NOT_OPEN");
  if (labels.some((label) => NON_RUNNABLE_LABELS.has(label))) {
    classificationFailures.push("LIFECYCLE_NOT_IMPLEMENTATION_RUNNABLE");
  }

  const providerContractDeclared =
    /\b(?:external[- ]provider contract|provider contract|payment[- ]provider|webhook payload|third[- ]party API schema)\b/i.test(
      fields["Acceptance criteria"],
    );
  const externalAuthorityDeclared =
    /\b(?:external authority|GitHub API|provider payload|queue association|webhook association|cloud API|provider contract|webhook payload)\b/i.test(
      fields["Acceptance criteria"],
    );
  const footprint = fields["Footprint & chain"];
  const operatorActions = fields["Operator actions"];
  const footprintDeclared =
    evidencePointers(footprint).size > 0 &&
    /\bCallers?\s*:\s*\S+/i.test(footprint) &&
    operatorActions.length > 0 &&
    (exactNone(operatorActions) || operatorActions.length >= 8);
  const controllerFootprintPaths = controllerTreeFootprintPaths(footprint);
  const decisions = fields["Decisions already made"];
  const decisionsUnresolved = /\b(?:TBD|unresolved|undecided|decision needed|open question)\b/i.test(decisions);
  const decisionsComplete =
    decisions.length > 0 && !decisionsUnresolved && (exactNone(decisions) || evidencePointers(decisions).size > 0);
  const glossary = fields["Glossary impact"];
  const routing = tier(fields["Tier + routing hint"]);
  const rules = [
    rule(
      "ready-00-placed-classified",
      classificationFailures.length === 0,
      [...new Set(classificationFailures)].sort(),
    ),
    rule(
      "ready-00-dependencies-resolved",
      dependencies.length === 0,
      dependencies.length === 0 ? [] : ["OPEN_NATIVE_DEPENDENCY"],
    ),
    rule("ready-01-repo-evidence", evidencePointers(fields.Context).size >= 2, ["REPO_EVIDENCE_INSUFFICIENT"]),
    rule("ready-02-explicit-non-goal", hasExplicitNonGoal(fields["Scope fence"]), ["NON_GOAL_MISSING"]),
    rule(
      "ready-03-acceptance-evidence",
      acceptanceDiagnostics.length > 0 &&
        acceptanceDiagnostics.every((diagnostic) => diagnostic.status === "pass") &&
        (!providerContractDeclared || /\btest[- ]mode\b/i.test(fields["Acceptance criteria"])),
      [
        providerContractDeclared && !/\btest[- ]mode\b/i.test(fields["Acceptance criteria"])
          ? "PROVIDER_TEST_MODE_EVIDENCE_MISSING"
          : "AC_EVIDENCE_NOT_DISCRIMINATING",
      ],
    ),
    rule("ready-04-runnable-verification", verificationCommands.length > 0, ["VERIFICATION_COMMAND_NOT_RUNNABLE"]),
    rule(
      "ready-05-footprint-operators",
      footprintDeclared && controllerFootprintPaths.length === 0,
      [
        ...(footprintDeclared ? [] : ["FOOTPRINT_OR_OPERATOR_DECLARATION_MISSING"]),
        ...(controllerFootprintPaths.length === 0 ? [] : ["FOOTPRINT_IN_CONTROLLER_REPOSITORY"]),
      ].sort(),
    ),
    rule("ready-06-decisions-resolved", decisionsComplete, [
      decisionsUnresolved ? "UNRESOLVED_DECISION_DECLARED" : "DECISION_RESOLUTION_UNPROVEN",
    ]),
    rule(
      "ready-07-terms-declared",
      glossary.length > 0 &&
        (exactNone(glossary, "none — no new or renamed public names.") ||
          /GLOSSARY\.md|(?:^|\b)Terms?\s*:/i.test(glossary)),
      ["GLOSSARY_IMPACT_UNDECLARED"],
    ),
    rule(
      "ready-08-authority-probe-timed",
      authorityProbeComplete(fields["External authority probe & evidence timing"]) &&
        (!externalAuthorityDeclared ||
          !exactNone(
            fields["External authority probe & evidence timing"],
            "none — no acceptance criterion depends on an external authority.",
          )),
      ["AUTHORITY_PROBE_OR_TIMING_MISSING"],
    ),
    rule(
      "ready-09-review-packet",
      routing !== null &&
        (routing.path === "fast"
          ? fastReviewNotApplicable(fields["Review packet seed"])
          : reviewPacketComplete(fields["Review packet seed"])),
      [routing === null ? "TIER_ROUTING_INVALID" : "FULL_PATH_REVIEW_PACKET_MISSING"],
    ),
  ];
  const reasonCodes = [...new Set(rules.flatMap((entry) => entry.reasonCodes))].sort();
  return {
    status: reasonCodes.length === 0 ? "ready" : "not-ready",
    checkedRules: rules,
    reasonCodes,
  };
}

function checkDraft(body, metadata) {
  const required = [
    "repository",
    "number",
    "state",
    "issueType",
    "milestone",
    "labels",
    "parentNumber",
    "dependencies",
  ];
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) fail("PROSPECTIVE_METADATA_INVALID");
  if (required.some((key) => !Object.hasOwn(metadata, key))) fail("PROSPECTIVE_METADATA_INCOMPLETE");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(metadata.repository ?? ""))) fail("REPOSITORY_INVALID");
  if (!Number.isInteger(metadata.number) || metadata.number < 1) fail("ISSUE_NUMBER_INVALID");
  if (typeof body !== "string") fail("FORM_BODY_INVALID");
  if (!Array.isArray(metadata.labels) || !Array.isArray(metadata.dependencies)) fail("PROSPECTIVE_METADATA_INVALID");
}

function collectionCoverage(collected) {
  return { pages: collected === 0 ? 0 : 1, collected, total: collected, complete: true };
}

export function evaluateProspectiveIssueReadiness({ body, metadata, checkedAt, checkerSha }) {
  checkDraft(body, metadata);
  const parsed = parseIssueFormBody(body);
  const valid = parsed.status === "ok";
  const verificationCommands = valid ? runnableCommands(parsed.fields["Verification plan"]) : [];
  const acceptanceDiagnostics = valid
    ? listEntries(parsed.fields["Acceptance criteria"]).map((entry, index) =>
        acceptanceEvidenceDiagnostic(entry, index + 1),
      )
    : [];
  const result = valid
    ? evaluateRules(metadata, parsed.fields, verificationCommands, acceptanceDiagnostics)
    : { status: "unknown", checkedRules: unknownRules(parsed.reasonCodes), reasonCodes: parsed.reasonCodes };
  return {
    schemaVersion: PROSPECTIVE_ISSUE_READINESS_RUN_SCHEMA_VERSION,
    claim: "structural-only-prospective",
    status: result.status,
    subject: {
      repository: metadata.repository,
      number: metadata.number,
      nodeId: metadata.nodeId ?? null,
      updatedAt: metadata.updatedAt ?? null,
    },
    facts: {
      state: metadata.state ?? null,
      issueType: metadata.issueType ?? null,
      milestone: metadata.milestone
        ? {
            id: metadata.milestone.id,
            number: metadata.milestone.number,
            title: metadata.milestone.title,
            description: metadata.milestone.description,
            state: metadata.milestone.state,
          }
        : null,
      labels: [...metadata.labels].sort(),
      hasParent: metadata.parentNumber !== null,
      parentNumber: metadata.parentNumber ?? null,
      dependencies: [...metadata.dependencies]
        .map((dependency) => ({ ...dependency }))
        .sort((left, right) => left.number - right.number),
    },
    checkedRules: result.checkedRules,
    reasonCodes: result.reasonCodes,
    // Preserve the v1 draft coverage shape for explicit inputs, not a live GitHub observation.
    coverage: {
      authorityComplete: true,
      issue: { initialRead: true, finalRead: true, revisionStable: true },
      labels: collectionCoverage(metadata.labels.length),
      dependencies: collectionCoverage(metadata.dependencies.length),
      comments: collectionCoverage(0),
      form: { parsed: valid, complete: valid && REQUIRED_FIELDS.every((field) => parsed.fields[field].length > 0) },
    },
    provenance: { checkedAt, checkerSha, source: "explicit-input" },
    semanticPressureTest: "not-evaluated",
    acceptanceDiagnostics,
    decompositionFacts: { acceptanceCriteriaCount: acceptanceDiagnostics.length, verificationCommands },
  };
}

function prospectiveArguments(argv) {
  const allowed = new Set(["--prospective-body", "--prospective-metadata", "--checker-sha"]);
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(option) || !value || value.startsWith("--")) fail("PROSPECTIVE_ARGUMENTS_INVALID");
    if (Object.hasOwn(values, option)) fail("PROSPECTIVE_ARGUMENTS_INVALID");
    values[option] = value;
  }
  if (!values["--prospective-body"] || !values["--prospective-metadata"]) {
    fail("PROSPECTIVE_ARGUMENTS_INCOMPLETE");
  }
  return values;
}

export async function main({
  env = process.env,
  logger = console,
  now = () => new Date(),
  argv = process.argv.slice(2),
  readTextFile = (file) => readFile(file, "utf8"),
} = {}) {
  try {
    const prospective = prospectiveArguments(argv);
    const checkerSha = prospective["--checker-sha"] ?? env.ISSUE_READINESS_CHECKER_SHA;
    if (!/^[a-f0-9]{40}$/i.test(String(checkerSha ?? ""))) fail("CHECKER_SHA_INVALID");
    const [body, metadataSource] = await Promise.all([
      readTextFile(prospective["--prospective-body"]),
      readTextFile(prospective["--prospective-metadata"]),
    ]);
    let metadata;
    try {
      metadata = JSON.parse(metadataSource);
    } catch {
      fail("PROSPECTIVE_METADATA_INVALID");
    }
    const record = evaluateProspectiveIssueReadiness({
      body,
      metadata,
      checkedAt: now().toISOString(),
      checkerSha: String(checkerSha).toLowerCase(),
    });
    logger.log(JSON.stringify(record));
    return { exitCode: 0, ...record };
  } catch (error) {
    logger.error(error instanceof IssueReadinessBoundaryError ? error.message : "PROSPECTIVE_INPUT_INVALID");
    return { exitCode: 2, receipt: null, commentAction: "not-attempted" };
  }
}

if (process.argv[1] && process.argv[1].endsWith("issue-readiness.mjs")) {
  const result = await main();
  process.exitCode = result.exitCode;
}
