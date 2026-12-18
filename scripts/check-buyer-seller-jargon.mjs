import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";

const defaultCheckedPaths = [
  "contracts/localization/locales/en.ts",
  "contracts/localization/locales/en",
  "bounded-contexts",
];

const localizationOnlyPatterns = [
  {
    label: "purchase-intent copy",
    pattern: /\bpurchase intent\b/i,
    guidance: "Use offer language in buyer-facing copy.",
  },
  {
    label: "cart-intent copy",
    pattern: /\bcart intent\b/i,
    guidance: "Use Buy Cart language in buyer-facing copy.",
  },
  {
    label: "qualified-hold copy",
    pattern: /\bqualified holds?\b/i,
    guidance: "Use the qualified owning term or a customer-safe status.",
  },
  {
    label: "on-hold sale review copy",
    pattern: /\bon hold\b/i,
    guidance: "Use customer-safe review or support-review language.",
  },
];

const publicBoundaryPatterns = [
  {
    label: "anonymous rail rate-limit code",
    pattern: /\banonymous_rail_rate_limited\b/,
    guidance: "Use anonymous_request_rate_limited for public API errors.",
  },
  {
    label: "anonymous rail locale key",
    pattern: /\banonymous\.rail\.rate\.limited\b/,
    guidance: "Use anonymous.request.rate.limited for user-facing locale keys.",
  },
];

const productLanguageDriftPatterns = [
  {
    label: "guaranteed savings claim",
    pattern: /\bguaranteed\s+(?:savings?|lower prices?|profits?)\b/i,
    guidance: "Describe an estimate or delivered comparison only when the underlying evidence exists.",
  },
  {
    label: "hands-free automation claim",
    pattern: /\b(?:fully automated|hands[- ]free|automatic(?:ally)?\s+(?:price|pack|ship|run your store))\b/i,
    guidance: "Use coming or draft language until the seller automation capability is shipped.",
  },
  {
    label: "cheapest delivered claim",
    pattern: /\b(?:cheapest|lowest)\s+delivered\b/i,
    guidance: "Use the delivered-cost comparison state instead of an unqualified superlative.",
  },
  {
    label: "unqualified availability claim",
    pattern: /\b(?:in stock everywhere|always available|all listings are live)\b/i,
    guidance: "Name the current availability state: available, estimated, unavailable, coming, or draft.",
  },
  {
    label: "merged product identity",
    pattern: /\b(?:card|item)\s+(?:art|image)\s+is\s+the\s+(?:estimate|delivered total|price)\b/i,
    guidance: "Keep catalog identity, imagery, estimates, and delivered totals distinct.",
  },
];

const requiredLanguageEvidence = [
  { label: "identity vocabulary", pattern: /\b(?:set|printing|collector number|variant)\b/i },
  { label: "condition vocabulary", pattern: /\b(?:condition|graded|grading)\b/i },
  { label: "estimate vocabulary", pattern: /\b(?:estimated|estimate|delivered total|exact)\b/i },
  { label: "availability vocabulary", pattern: /\b(?:unavailable|available|coming|draft)\b/i },
  { label: "non-card merchandise vocabulary", pattern: /\b(?:sealed|booster|collection box|supplies|apparel)\b/i },
];

export function findBuyerSellerJargonViolations({
  rootDir = process.cwd(),
  files,
  includeLanguageEvidence = files == null,
} = {}) {
  const candidates = files ?? listCandidateFiles(rootDir);
  const violations = [];

  for (const relativeFile of candidates) {
    const absoluteFile = path.join(rootDir, relativeFile);
    if (!fs.existsSync(absoluteFile) || !fs.statSync(absoluteFile).isFile()) {
      continue;
    }

    const text = fs.readFileSync(absoluteFile, "utf8");
    const patterns = isEnglishLocalizationFile(relativeFile)
      ? [...localizationOnlyPatterns, ...publicBoundaryPatterns, ...productLanguageDriftPatterns]
      : publicBoundaryPatterns;

    for (const rule of patterns) {
      for (const match of text.matchAll(
        new RegExp(
          rule.pattern.source,
          rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`,
        ),
      )) {
        const { line, column } = lineColumnFor(text, match.index ?? 0);
        violations.push(`${relativeFile}:${line}:${column} ${rule.label}: ${rule.guidance}`);
      }
    }
  }

  if (includeLanguageEvidence) {
    const evidenceText = candidates
      .filter((relativeFile) => isEnglishLocalizationFile(relativeFile))
      .map((relativeFile) => fs.readFileSync(path.join(rootDir, relativeFile), "utf8"))
      .join("\n");
    for (const evidence of requiredLanguageEvidence) {
      if (!evidence.pattern.test(evidenceText)) {
        violations.push(
          `contracts/localization/locales/en: missing ${evidence.label}; ${languageEvidenceGuidance(evidence.label)}`,
        );
      }
    }
  }

  return violations;
}

function languageEvidenceGuidance(label) {
  return `keep ${label} represented in the English product language catalog`;
}

function listCandidateFiles(rootDir) {
  const gitFiles = execFileSync("git", ["ls-files", "*.ts", "*.tsx"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  return gitFiles.filter((file) => {
    const normalized = file.replaceAll("\\", "/");
    return defaultCheckedPaths.some(
      (checkedPath) => normalized === checkedPath || normalized.startsWith(`${checkedPath}/`),
    );
  });
}

function isEnglishLocalizationFile(relativeFile) {
  const normalized = relativeFile.replaceAll("\\", "/");
  return (
    normalized === "contracts/localization/locales/en.ts" || normalized.startsWith("contracts/localization/locales/en/")
  );
}

function lineColumnFor(text, index) {
  const before = text.slice(0, index);
  const lines = before.split(/\r?\n/);
  return {
    line: lines.length,
    column: lines[lines.length - 1].length + 1,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const violations = findBuyerSellerJargonViolations();

  if (violations.length > 0) {
    console.error("Buyer/seller jargon check failed:");
    for (const violation of violations) {
      console.error(`- ${violation}`);
    }
    process.exit(1);
  }

  console.log("Buyer/seller jargon check passed.");
}
