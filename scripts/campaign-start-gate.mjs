#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "@chase-sets/typescript-compiler-api";
import { isIsoTimestamp, validateEvidenceReference } from "./marketplace-evidence-references.mjs";
import { readEnv, readOption } from "./lib/cli-options.mjs";
import { repoRoot as defaultRepoRoot } from "./lib/repo.mjs";

// Campaign-start gate: the checklist that starts the 30-day pre-launch clock.
// This is a checklist gate, not a build — most of the underlying feature
// surfaces are already implemented, so most rows here are verified directly
// against repository content. The one row that genuinely cannot be verified
// from source (a live signup completing in production, becoming visible to
// admins, and delivering a confirmation) is operator-attested and stays
// "pending" until real evidence is supplied.

export const CAMPAIGN_START_GATE_VERSION = "campaign-start-gate/v1";

// Canonical recorded campaign-start date, mirrored from
// docs/campaigns/30-day-content-calendar.md. Update both together if the
// business date changes.
export const CAMPAIGN_GO_DATE = "2026-07-20";
export const CAMPAIGN_CONTENT_CALENDAR_PATH = "docs/campaigns/30-day-content-calendar.md";

export const LAUNCH_CONFIG_PATH = "bounded-contexts/public-presence/features/waitlist/ui/launch-config.ts";

// The Corten public app serves the policy pages, so the gate reads its route table and requires a
// route declaration for each page rather than the existence of a file.
export const PUBLIC_APP_ROUTES_PATH = "deployables/corten-pilot/public/src/app.rs";
export const REQUIRED_PUBLIC_POLICY_ROUTES = ["/privacy", "/terms"];

// The canonical Privacy disclosure now lives in the Public Policy Artifact,
// not in a route-local locale string. This gate reads the artifact's
// `cookies-and-analytics` subject through the TypeScript AST — the same
// operative `draftText` the /privacy page renders — so a passing row means the
// published notice really discloses campaign attribution, and moving or
// emptying that subject fails the gate instead of silently passing on an
// unrelated `utm` token elsewhere in a locale catalogue.
export const PRIVACY_POLICY_SOURCE_PATH = "bounded-contexts/public-presence/features/policies/domain/privacy-policy.ts";
export const PRIVACY_CAMPAIGN_DISCLOSURE_SUBJECT_ID = "cookies-and-analytics";
export const REQUIRED_PRIVACY_CAMPAIGN_DISCLOSURE_TOKENS = [
  // The notice says in plain words what the utm_* parameters and the referrer are.
  "those records contain the page, the campaign tags and the page you came from",
  "we keep the campaign and referral details with your signup",
];

export const LANDING_CONVERSION_SURFACE_FILES = [
  "deployables/corten-pilot/public/src/home.rs",
  "deployables/corten-pilot/public/src/views/home_page.rs",
  "deployables/corten-pilot/admin/src/growth/waitlist.rs",
  "deployables/corten-pilot/admin/src/growth/views/waitlist_page.rs",
  "bounded-contexts/public-presence/features/waitlist/integrations/transactional-email/transactional-email-intents.ts",
  "deployables/corten-pilot/public/src/welcome.rs",
  "deployables/corten-pilot/public/src/views/welcome_page.rs",
];

export const ANALYTICS_CAPTURE_FILES = [
  "bounded-contexts/public-presence/features/waitlist/api/analytics.ts",
  "bounded-contexts/public-presence/features/waitlist/ui/analytics.ts",
  "deployables/corten-pilot/admin/src/growth/campaign.rs",
  "deployables/corten-pilot/admin/src/growth/views/campaign_page.rs",
];

const ANALYTICS_UTM_REFERENCE_FILES = [
  "bounded-contexts/public-presence/features/waitlist/api/analytics.ts",
  "deployables/corten-pilot/admin/src/growth/campaign.rs",
];

export function parseCampaignStartGateArgs(argv, env = process.env) {
  return {
    repoRoot: readOption(argv, "--repo-root") ?? readEnv("CAMPAIGN_START_GATE_REPO_ROOT", env) ?? defaultRepoRoot,
    operatorEvidencePath:
      readOption(argv, "--operator-evidence") ?? readEnv("CAMPAIGN_START_GATE_OPERATOR_EVIDENCE", env),
    reference: readOption(argv, "--reference") ?? readEnv("CAMPAIGN_START_GATE_REFERENCE", env),
    owner: readOption(argv, "--owner") ?? readEnv("CAMPAIGN_START_GATE_OWNER", env) ?? "Operations",
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
  };
}

export async function runCampaignStartGate(options) {
  const operatorEvidence = options.operatorEvidencePath ? await readJsonInput(options.operatorEvidencePath) : null;
  return buildCampaignStartGateChecklist({ ...options, operatorEvidence });
}

export function buildCampaignStartGateChecklist(input) {
  const repoRootPath = input.repoRoot ?? defaultRepoRoot;
  const errors = [];

  if (!isNonEmptyString(input.reference)) {
    errors.push("Campaign start gate requires a reference.");
  } else {
    validateEvidenceReference("Campaign start gate reference", input.reference, errors);
  }
  if (!isNonEmptyString(input.owner)) {
    errors.push("Campaign start gate requires an owner.");
  }
  if (!isIsoTimestamp(input.checkedAt)) {
    errors.push("Campaign start gate checkedAt must be an ISO timestamp.");
  }

  const checklist = [
    buildLandingConversionRow(repoRootPath),
    buildAnalyticsUtmRow(repoRootPath),
    buildLegalPrivacyRow(repoRootPath),
    buildLaunchTimelineRow(repoRootPath),
    buildCampaignGoDateRow(repoRootPath),
    buildWaitlistProductionRow(input.operatorEvidence),
  ];

  for (const row of checklist) {
    if (row.status !== "pass") {
      errors.push(`${row.key}: ${row.note}`);
    }
  }

  return {
    schemaVersion: CAMPAIGN_START_GATE_VERSION,
    reference: input.reference ?? null,
    owner: input.owner,
    checkedAt: input.checkedAt,
    campaignGoDate: CAMPAIGN_GO_DATE,
    checklist,
    passesCampaignStartGate: checklist.every((row) => row.status === "pass"),
    operatorSetup: buildOperatorSetup(checklist),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function buildLandingConversionRow(repoRootPath) {
  const missingFiles = LANDING_CONVERSION_SURFACE_FILES.filter(
    (relativePath) => !existsSync(path.join(repoRootPath, relativePath)),
  );
  const status = missingFiles.length === 0 ? "pass" : "fail";
  return {
    key: "landing-conversion-slices-landed",
    label: "Landing-conversion slices landed (signup form, admin visibility, confirmation path)",
    automated: true,
    status,
    evidence: { checkedFiles: LANDING_CONVERSION_SURFACE_FILES, missingFiles },
    note:
      status === "pass"
        ? "All landing-conversion waitlist surfaces are present in the repository."
        : `Missing landing-conversion surface file(s): ${missingFiles.join(", ")}.`,
  };
}

function buildAnalyticsUtmRow(repoRootPath) {
  const missingFiles = ANALYTICS_CAPTURE_FILES.filter(
    (relativePath) => !existsSync(path.join(repoRootPath, relativePath)),
  );
  const missingUtmReferences = ANALYTICS_UTM_REFERENCE_FILES.filter((relativePath) => {
    const fullPath = path.join(repoRootPath, relativePath);
    if (!existsSync(fullPath)) {
      return true;
    }
    return !/utm/i.test(readFileSync(fullPath, "utf8"));
  });
  const status = missingFiles.length === 0 && missingUtmReferences.length === 0 ? "pass" : "fail";
  return {
    key: "analytics-utm-capture",
    label: "Analytics/UTM capture wired for campaign attribution",
    automated: true,
    status,
    evidence: { checkedFiles: ANALYTICS_CAPTURE_FILES, missingFiles, missingUtmReferences },
    note:
      status === "pass"
        ? "Waitlist analytics and campaign-analytics surfaces are present and reference UTM attribution."
        : `Analytics/UTM capture evidence incomplete: missing files [${missingFiles.join(", ")}]; missing UTM references in [${missingUtmReferences.join(", ")}].`,
  };
}

/**
 * Reads the operative `draftText` of one Public Policy Artifact subject
 * through the TypeScript AST. Returns `null` when the artifact, the subject,
 * or a literal draft text cannot be resolved, so every unresolved shape fails
 * the gate rather than defaulting to satisfied.
 */
export function readPolicyArtifactSubjectDraftText(source, subjectId) {
  let sourceFile;
  try {
    sourceFile = ts.createSourceFile("privacy-policy.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  } catch {
    return null;
  }

  const literalPropertyText = (objectLiteral, propertyName) => {
    for (const property of objectLiteral.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name = ts.isIdentifier(property.name)
        ? property.name.text
        : ts.isStringLiteralLike(property.name)
          ? property.name.text
          : undefined;
      if (name !== propertyName) continue;
      return concatenatedStringLiteral(property.initializer);
    }
    return null;
  };

  let found = null;
  const visit = (node) => {
    if (found === null && ts.isObjectLiteralExpression(node)) {
      const id = literalPropertyText(node, "id");
      if (id === subjectId) {
        found = literalPropertyText(node, "draftText");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Resolves a string literal or a `"a" + "b"` concatenation of string
 *  literals; anything else is unresolved. */
function concatenatedStringLiteral(expression) {
  if (ts.isStringLiteralLike(expression)) return expression.text;
  if (ts.isParenthesizedExpression(expression)) return concatenatedStringLiteral(expression.expression);
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = concatenatedStringLiteral(expression.left);
    const right = concatenatedStringLiteral(expression.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

function buildLegalPrivacyRow(repoRootPath) {
  const routesPath = path.join(repoRootPath, PUBLIC_APP_ROUTES_PATH);
  const routeTable = existsSync(routesPath) ? readFileSync(routesPath, "utf8") : "";
  const missingRoutes = REQUIRED_PUBLIC_POLICY_ROUTES.filter(
    (routePath) => !routeTable.includes(`#[route("${routePath}"`),
  );
  const privacySourcePath = path.join(repoRootPath, PRIVACY_POLICY_SOURCE_PATH);
  const privacySourceExists = existsSync(privacySourcePath);
  const canonicalDisclosure = privacySourceExists
    ? readPolicyArtifactSubjectDraftText(
        readFileSync(privacySourcePath, "utf8"),
        PRIVACY_CAMPAIGN_DISCLOSURE_SUBJECT_ID,
      )
    : null;
  const canonicalSubjectResolved = typeof canonicalDisclosure === "string";
  const lowered = canonicalSubjectResolved ? canonicalDisclosure.toLowerCase() : "";
  const missingDisclosureTokens = canonicalSubjectResolved
    ? REQUIRED_PRIVACY_CAMPAIGN_DISCLOSURE_TOKENS.filter((token) => !lowered.includes(token))
    : [...REQUIRED_PRIVACY_CAMPAIGN_DISCLOSURE_TOKENS];
  const disclosesCampaignAttribution = canonicalSubjectResolved && missingDisclosureTokens.length === 0;
  const status = missingRoutes.length === 0 && disclosesCampaignAttribution ? "pass" : "fail";
  return {
    key: "legal-privacy-surfaces-adequate",
    label: "Legal/privacy surfaces adequate for collecting signups",
    automated: true,
    status,
    evidence: {
      publicAppRoutesPath: PUBLIC_APP_ROUTES_PATH,
      missingRoutes,
      canonicalPrivacySourcePath: PRIVACY_POLICY_SOURCE_PATH,
      canonicalPrivacySubjectId: PRIVACY_CAMPAIGN_DISCLOSURE_SUBJECT_ID,
      privacySourceExists,
      canonicalSubjectResolved,
      missingDisclosureTokens,
      disclosesCampaignAttribution,
    },
    note:
      status === "pass"
        ? `Privacy and terms routes exist and the canonical '${PRIVACY_CAMPAIGN_DISCLOSURE_SUBJECT_ID}' Privacy subject discloses UTM/referrer collection.`
        : `Legal/privacy evidence incomplete: missing routes [${missingRoutes.join(", ")}]; canonical Privacy subject resolved=${canonicalSubjectResolved}; missing disclosure tokens [${missingDisclosureTokens.join(", ")}].`,
  };
}

function buildLaunchTimelineRow(repoRootPath) {
  const fullPath = path.join(repoRootPath, LAUNCH_CONFIG_PATH);
  const exists = existsSync(fullPath);
  const content = exists ? readFileSync(fullPath, "utf8") : "";
  const source = ts.createSourceFile("launch-config.ts", content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const exports = source.statements.filter(
    (statement) =>
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  );
  const launchTimelineExport = exports.length === 1 && ts.isVariableStatement(exports[0]) ? exports[0] : undefined;
  const declaration =
    launchTimelineExport?.declarationList.declarations.length === 1
      ? launchTimelineExport.declarationList.declarations[0]
      : undefined;
  let initializer =
    declaration && ts.isIdentifier(declaration.name) && declaration.name.text === "launchTimeline"
      ? declaration.initializer
      : undefined;
  if (initializer && ts.isAsExpression(initializer)) initializer = initializer.expression;
  const countKeys = ["waveOneInviteCount", "waveTwoInviteCount", "waveThreeInviteCount"];
  // Fail closed on added date/window fields, computed values, spreads, or an
  // unresolved config. Only the existing policy-count calls belong here.
  const policyCountsOnly = Boolean(
    source.parseDiagnostics.length === 0 &&
    initializer &&
    ts.isObjectLiteralExpression(initializer) &&
    initializer.properties.length === countKeys.length &&
    countKeys.every((key, index) =>
      initializer.properties.some(
        (property) =>
          ts.isPropertyAssignment(property) &&
          ts.isIdentifier(property.name) &&
          property.name.text === key &&
          ts.isCallExpression(property.initializer) &&
          ts.isIdentifier(property.initializer.expression) &&
          property.initializer.expression.text === "inviteCount" &&
          property.initializer.arguments.length === 1 &&
          ts.isNumericLiteral(property.initializer.arguments[0]) &&
          property.initializer.arguments[0].text === String(index + 1),
      ),
    ),
  );
  const status = exists && policyCountsOnly ? "pass" : "fail";
  return {
    key: "launch-timeline-synced",
    label: "Launch timeline messaging synced with the canonical source",
    automated: true,
    status,
    evidence: {
      path: LAUNCH_CONFIG_PATH,
      exists,
      policyCountsOnly,
    },
    note:
      status === "pass"
        ? "launch-config.ts carries only policy-owned invite counts, with no public launch date or beta window."
        : "launch-config.ts must export only the three policy-owned invite counts; public dates and beta windows are not permitted.",
  };
}

function buildCampaignGoDateRow(repoRootPath) {
  const fullPath = path.join(repoRootPath, CAMPAIGN_CONTENT_CALENDAR_PATH);
  const exists = existsSync(fullPath);
  const content = exists ? readFileSync(fullPath, "utf8") : "";
  const recorded = content.includes(CAMPAIGN_GO_DATE);
  const status = exists && recorded ? "pass" : "fail";
  return {
    key: "campaign-go-date-recorded",
    label: "Campaign go date recorded",
    automated: true,
    status,
    evidence: { path: CAMPAIGN_CONTENT_CALENDAR_PATH, exists, recorded, campaignGoDate: CAMPAIGN_GO_DATE },
    note:
      status === "pass"
        ? `Campaign go date ${CAMPAIGN_GO_DATE} is recorded in ${CAMPAIGN_CONTENT_CALENDAR_PATH}.`
        : `Campaign go date ${CAMPAIGN_GO_DATE} is not recorded in ${CAMPAIGN_CONTENT_CALENDAR_PATH}.`,
  };
}

function buildWaitlistProductionRow(operatorEvidence) {
  const evidence = isRecord(operatorEvidence?.waitlistProductionVerification)
    ? operatorEvidence.waitlistProductionVerification
    : null;
  const rowErrors = [];

  if (!evidence) {
    rowErrors.push(
      "requires operator evidence (waitlistProductionVerification) recording a live production signup, admin visibility, and confirmation delivery.",
    );
  } else {
    if (!isIsoTimestamp(evidence.verifiedAt)) {
      rowErrors.push("verifiedAt must be an ISO timestamp.");
    }
    validateEvidenceReference("evidenceReference", evidence.evidenceReference, rowErrors);
    if (evidence.signupCompleted !== true) {
      rowErrors.push("signupCompleted must be true.");
    }
    if (evidence.adminVisible !== true) {
      rowErrors.push("adminVisible must be true.");
    }
    if (evidence.confirmationDelivered !== true) {
      rowErrors.push("confirmationDelivered must be true.");
    }
  }

  const status = rowErrors.length === 0 ? "pass" : "pending";
  return {
    key: "waitlist-signup-verified-in-production",
    label: "Waitlist signup verified end-to-end in production (signup -> admin visibility -> confirmation)",
    automated: false,
    status,
    evidence: evidence
      ? {
          verifiedAt: evidence.verifiedAt ?? null,
          evidenceReference: evidence.evidenceReference ?? null,
          signupCompleted: evidence.signupCompleted === true,
          adminVisible: evidence.adminVisible === true,
          confirmationDelivered: evidence.confirmationDelivered === true,
        }
      : null,
    note:
      status === "pass"
        ? "Operator recorded a live production waitlist signup verified through admin visibility and confirmation delivery."
        : `Waitlist production verification pending: ${rowErrors.join(" ")}`,
  };
}

function buildOperatorSetup(checklist) {
  const pendingRows = checklist.filter((row) => row.status !== "pass");
  return {
    pendingKeys: pendingRows.map((row) => row.key),
    operatorEvidenceCommand:
      "pnpm run ops campaign:start-gate -- --operator-evidence <evidence.json> --reference <reference> --owner <name>",
    notes: [
      "Automated rows are derived from repository content only; they do not prove production behavior.",
      "Complete a real waitlist signup against the production host, confirm it is visible on the admin waitlist page, confirm the confirmation email arrives, then record verifiedAt/evidenceReference/legs in the operator evidence file.",
      "Re-run this gate after supplying operator evidence; the gate only passes once every row, including production verification, reports pass.",
    ],
  };
}

async function main(argv, env = process.env) {
  const options = parseCampaignStartGateArgs(argv, env);
  const optionErrors = validateOptions(options);
  if (optionErrors.length > 0) {
    for (const error of optionErrors) {
      console.error(error);
    }
    return 2;
  }

  const checklist = await runCampaignStartGate(options);
  console.log(JSON.stringify(checklist, null, 2));
  if (!checklist.passesCampaignStartGate) {
    console.error("Campaign start gate checklist is not complete.");
    return 1;
  }
  return 0;
}

function validateOptions(options) {
  const errors = [];
  if (!isNonEmptyString(options.reference)) {
    errors.push("CAMPAIGN_START_GATE_REFERENCE or --reference is required.");
  }
  return errors;
}

export async function readJsonInput(inputPath, readStdinImpl = readStdin) {
  if (inputPath === "-") {
    return JSON.parse(await readStdinImpl());
  }
  return JSON.parse(await readFile(inputPath, "utf8"));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
