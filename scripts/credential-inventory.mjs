// Credential inventory: one entry per GitHub Actions secret name set in the
// repository or any environment, plus the names workflows reference but
// deliberately leave unset (`optional`), plus agent-only names (empty GitHub
// scope). Terms are defined in docs/runbooks/credential-rotation.md. This module
// reads only names and inventory metadata, never secret values.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { STRIPE_KEY_CASES } from "./stripe-key-mode.mjs";

export const CREDENTIAL_INVENTORY_PATH = ".github/credential-inventory.json";
export const REPOSITORY_SCOPE = "repository";
export const ENTRY_KINDS = Object.freeze(["credential", "identifier"]);
export const ROTATION_KINDS = Object.freeze(["automatic", "assisted", "external-owner", "on-demand"]);
export const LIVENESS_KINDS = Object.freeze([
  "digitalocean-account",
  "github-token",
  "spaces-bucket",
  "spaces-bucket-bundle",
  "spaces-list-buckets",
]);
export const SPACES_LIVENESS_KINDS = Object.freeze(["spaces-bucket", "spaces-list-buckets"]);
const SPACES_BUCKET_LIVENESS_KINDS = ["spaces-bucket", "spaces-bucket-bundle"];
export const ASSISTED_MAX_AGE_DAYS = 365;

const ENTRY_KEYS = new Set([
  "name",
  "scope",
  "valueGroups",
  "kind",
  "rotation",
  "owner",
  "providerExpiryDays",
  "maxAgeDays",
  "liveness",
  "pairedWith",
  "proofWorkflows",
  "optional",
]);
const AGENT_TIER_KEYS = new Set(["project", "keys", "accounts"]);
const AGENT_TIER_KEY_KEYS = new Set(["name", "testPrefixes"]);
const AGENT_TIER_ACCOUNT_KEYS = new Set(["name", "machineAccount", "access", "tokenExpiresOn"]);
// The account names with-secrets.ps1 -Account accepts.
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Liveness kinds that reach a whole provider account, and name classes the
// agent-tier decision keeps out of the tier whatever their scope.
const AGENT_TIER_REFUSED_LIVENESS = Object.freeze(["digitalocean-account", "spaces-list-buckets"]);
const AGENT_TIER_REFUSED_PREFIXES = Object.freeze(["DIGITALOCEAN_", "SES_", "TCGPLAYER_"]);
const AGENT_TIER_REFUSED_INFIX = "ADMIN_PASSWORD";
// The STRIPE_KEY_CASES family each Stripe key role's value belongs to.
const STRIPE_KEY_FAMILIES = new Map([
  ["STRIPE_P1_PUBLISHABLE_KEY", "publishable"],
  ["STRIPE_P1_SECRET_KEY", "server"],
  ["STRIPE_PUBLISHABLE_KEY", "publishable"],
  ["STRIPE_SECRET_KEY", "server"],
]);
const PRINTABLE = /^[\x21-\x7E]+$/;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const WORKFLOW_FILE = /^[A-Za-z0-9._-]+\.ya?ml$/;
// `steps.runtime_secrets.outcome` and `steps.secrets.outputs` are not secret
// references, so the context name must not follow a word character or a dot.
const SECRET_REFERENCE = /(?<![\w.-])secrets\.([A-Za-z_][A-Za-z0-9_]*)/g;
const SECRET_INDEX = /(?<![\w.-])secrets\s*\[/;
const IMPLICIT_SECRETS = new Set(["GITHUB_TOKEN"]);
const SCANNED_ROOTS = [".github/workflows", ".github/actions"];

export function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameMembers(left, right) {
  return left.length === right.length && left.every((member) => right.includes(member));
}

// Returns `{ errors, inventory }`. `inventory` is null when any error exists;
// otherwise every entry carries its normalized `scope` list and `valueGroups`.
export function validateCredentialInventory(value) {
  const errors = [];
  if (!plainObject(value) || value.schemaVersion !== 1) {
    return { errors: ["inventory must be an object with schemaVersion 1"], inventory: null };
  }
  const environments = value.environments;
  if (
    !Array.isArray(environments) ||
    environments.length === 0 ||
    environments.some(
      (name) => typeof name !== "string" || !ENVIRONMENT_NAME.test(name) || name === REPOSITORY_SCOPE,
    ) ||
    new Set(environments).size !== environments.length
  ) {
    errors.push("environments must be a non-empty list of unique environment names");
  }
  if (!Array.isArray(value.secrets) || value.secrets.length === 0) {
    errors.push("secrets must be a non-empty list");
    return { errors, inventory: null };
  }
  const knownScopes = new Set([REPOSITORY_SCOPE, ...(Array.isArray(environments) ? environments : [])]);
  const names = value.secrets.map((entry) => (plainObject(entry) ? entry.name : undefined));
  const byName = new Map();
  for (const [index, entry] of value.secrets.entries()) {
    const label = typeof entry?.name === "string" ? entry.name : `secrets[${index}]`;
    if (!plainObject(entry)) {
      errors.push(`${label}: entry must be an object`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) errors.push(`${label}: unknown key ${key}`);
    }
    if (typeof entry.name !== "string" || !SECRET_NAME.test(entry.name) || entry.name.startsWith("GITHUB_")) {
      errors.push(`${label}: name must be a GitHub secret name`);
      continue;
    }
    if (byName.has(entry.name)) errors.push(`${label}: duplicate entry`);
    if (index > 0 && typeof names[index - 1] === "string" && names[index - 1] >= entry.name) {
      errors.push(`${label}: entries must be sorted by name`);
    }
    byName.set(entry.name, entry);
    validateEntry(entry, label, knownScopes, errors);
  }
  for (const entry of byName.values()) {
    for (const partner of Array.isArray(entry.pairedWith) ? entry.pairedWith : []) {
      const other = byName.get(partner);
      if (!other) errors.push(`${entry.name}: pairedWith ${partner} has no entry`);
      else if (!Array.isArray(other.pairedWith) || !other.pairedWith.includes(entry.name)) {
        errors.push(`${entry.name}: pairedWith ${partner} is not reciprocated`);
      }
    }
    if (SPACES_LIVENESS_KINDS.includes(entry.liveness?.kind)) {
      const partner = byName.get(entry.pairedWith?.[0]);
      if (entry.pairedWith?.length !== 1 || !partner) {
        errors.push(`${entry.name}: Spaces liveness needs exactly one pairedWith secret key`);
      } else if (
        partner.liveness !== null ||
        !sameMembers(normalizedScope(partner.scope), normalizedScope(entry.scope))
      ) {
        errors.push(
          `${entry.name}: Spaces liveness partner ${partner.name} must share its scope and carry no liveness`,
        );
      }
    }
  }
  const agentTier = value.agentTier === undefined ? null : validateAgentTier(value.agentTier, byName, errors);
  const agentNames = new Set(agentTier?.keys.map(({ name }) => name));
  for (const entry of byName.values()) {
    if (Array.isArray(entry.scope) && entry.scope.length === 0 && !agentNames.has(entry.name)) {
      errors.push(`${entry.name}: an empty scope requires agent-tier membership`);
    }
  }
  if (errors.length > 0) return { errors, inventory: null };
  const entries = value.secrets.map((entry) => {
    const scope = normalizedScope(entry.scope);
    return {
      ...entry,
      scope,
      valueGroups: entry.valueGroups ?? scope.map((member) => [member]),
      optional: entry.optional === true,
    };
  });
  return {
    errors,
    inventory: {
      environments: [...environments],
      scopes: [REPOSITORY_SCOPE, ...environments],
      entries,
      byName: new Map(entries.map((entry) => [entry.name, entry])),
      agentTier,
    },
  };
}

function normalizedScope(scope) {
  return scope === REPOSITORY_SCOPE ? [REPOSITORY_SCOPE] : Array.isArray(scope) ? scope : [];
}

// Production-environment jobs can read repository secrets, so a repository
// scope reaches production too.
function reachesProduction(entry) {
  const scope = normalizedScope(entry.scope);
  return scope.includes("production") || scope.includes(REPOSITORY_SCOPE);
}

// The agent tier: the test values a lane may receive through
// scripts/agent-secrets/with-secrets.ps1. Every entry it does not list is
// CI/deploy-only. Returns `{ project, keys, accounts }`, pushing one named
// error per refused key or account.
function validateAgentTier(tier, byName, errors) {
  if (!plainObject(tier) || typeof tier.project !== "string" || tier.project === "" || !Array.isArray(tier.keys)) {
    errors.push("agentTier must be an object with project and keys");
    return null;
  }
  for (const key of Object.keys(tier)) {
    if (!AGENT_TIER_KEYS.has(key)) errors.push(`agentTier: unknown key ${key}`);
  }
  const listed = new Map();
  for (const [index, key] of tier.keys.entries()) {
    const label = `agentTier ${typeof key?.name === "string" ? key.name : `keys[${index}]`}`;
    if (!plainObject(key) || typeof key.name !== "string" || !SECRET_NAME.test(key.name)) {
      errors.push(`${label}: key must be { name, testPrefixes } with a secret name`);
      continue;
    }
    for (const field of Object.keys(key)) {
      if (!AGENT_TIER_KEY_KEYS.has(field)) errors.push(`${label}: unknown key ${field}`);
    }
    if (
      !Array.isArray(key.testPrefixes) ||
      key.testPrefixes.some((prefix) => typeof prefix !== "string" || !PRINTABLE.test(prefix)) ||
      new Set(key.testPrefixes).size !== key.testPrefixes.length
    ) {
      errors.push(`${label}: testPrefixes must list unique printable prefixes`);
    }
    const duplicate = listed.has(key.name);
    if (duplicate) errors.push(`${label}: duplicate key`);
    const previous = tier.keys[index - 1]?.name;
    if (index > 0 && typeof previous === "string" && previous >= key.name) {
      errors.push(`${label}: keys must be sorted by name`);
    }
    if (!duplicate) listed.set(key.name, key);
  }
  for (const key of listed.values()) {
    const label = `agentTier ${key.name}`;
    const entry = byName.get(key.name);
    if (!entry) {
      errors.push(`${label}: has no credential inventory entry`);
      continue;
    }
    if (
      AGENT_TIER_REFUSED_PREFIXES.some((prefix) => key.name.startsWith(prefix)) ||
      key.name.includes(AGENT_TIER_REFUSED_INFIX)
    ) {
      errors.push(`${label}: DIGITALOCEAN_, SES_, TCGPLAYER_ and ADMIN_PASSWORD names are CI/deploy-only`);
    }
    if (AGENT_TIER_REFUSED_LIVENESS.includes(entry.liveness?.kind)) {
      errors.push(`${label}: ${entry.liveness.kind} liveness reaches a whole account, so it is CI/deploy-only`);
    }
    if (entry.rotation === "external-owner") errors.push(`${label}: external-owner entries are CI/deploy-only`);
    if (entry.rotation === "on-demand") errors.push(`${label}: on-demand entries are CI/deploy-only`);
    const partners = Array.isArray(entry.pairedWith) ? entry.pairedWith : [];
    for (const partner of partners) {
      if (!listed.has(partner)) errors.push(`${label}: pairedWith ${partner} is not in the agent tier`);
    }
    validateAgentTierSpacesPair(entry, partners, byName, label, errors);
    const family = STRIPE_KEY_FAMILIES.get(key.name);
    if (family && Array.isArray(key.testPrefixes)) {
      const expected = STRIPE_KEY_CASES.filter((stripe) => stripe.family === family && stripe.mode === "test").map(
        (stripe) => stripe.prefix,
      );
      if (!sameMembers(key.testPrefixes, expected)) {
        errors.push(`${label}: testPrefixes must be ${expected.join(", ")} from STRIPE_KEY_CASES`);
      }
    }
  }
  return {
    project: tier.project,
    keys: [...listed.values()].map((key) => ({
      name: key.name,
      testPrefixes: Array.isArray(key.testPrefixes) ? [...key.testPrefixes] : [],
    })),
    accounts: validateAgentTierAccounts(tier.accounts, errors),
  };
}

// True for a real calendar day written `YYYY-MM-DD`.
function isCalendarDate(value) {
  const match = typeof value === "string" ? CALENDAR_DATE.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// The Bitwarden machine accounts whose tokens lanes hold, each with the expiry
// recorded when its token was minted (runbook "Agent Token Renewal"). An
// absent list is empty.
function validateAgentTierAccounts(accounts, errors) {
  if (accounts === undefined) return [];
  if (!Array.isArray(accounts)) {
    errors.push("agentTier: accounts must be a list");
    return [];
  }
  const seen = new Set();
  for (const [index, account] of accounts.entries()) {
    const label = `agentTier account ${typeof account?.name === "string" ? account.name : `accounts[${index}]`}`;
    if (!plainObject(account)) {
      errors.push(`${label}: account must be an object`);
      continue;
    }
    for (const field of Object.keys(account)) {
      if (!AGENT_TIER_ACCOUNT_KEYS.has(field)) errors.push(`${label}: unknown key ${field}`);
    }
    if (typeof account.name !== "string" || !ACCOUNT_NAME.test(account.name)) {
      errors.push(`${label}: name must match ${ACCOUNT_NAME.source}`);
    } else if (seen.has(account.name)) {
      errors.push(`${label}: duplicate account`);
    }
    seen.add(account.name);
    if (typeof account.machineAccount !== "string" || !PRINTABLE.test(account.machineAccount)) {
      errors.push(`${label}: machineAccount must be a printable name`);
    }
    if (account.access !== "read") errors.push(`${label}: access must be read`);
    if (account.tokenExpiresOn !== null && !isCalendarDate(account.tokenExpiresOn)) {
      errors.push(`${label}: tokenExpiresOn must be a YYYY-MM-DD date or null`);
    }
  }
  return accounts
    .filter(plainObject)
    .map(({ name, machineAccount, access, tokenExpiresOn }) => ({ name, machineAccount, access, tokenExpiresOn }));
}

// The Spaces pair rule: a pair joins only when neither member's scope reaches
// production and no production-reaching entry uses its spaces-bucket bucket.
function validateAgentTierSpacesPair(entry, partners, byName, label, errors) {
  const isSpaces = (value) =>
    SPACES_LIVENESS_KINDS.includes(value?.liveness?.kind) || value?.liveness?.kind === "spaces-bucket-bundle";
  const holder = isSpaces(entry) ? entry : partners.map((partner) => byName.get(partner)).find(isSpaces);
  if (!holder) return;
  const holderPartners = Array.isArray(holder.pairedWith) ? holder.pairedWith : [];
  const members = [holder, ...holderPartners.map((partner) => byName.get(partner)).filter(Boolean)];
  if (members.some(reachesProduction)) {
    errors.push(`${label}: Spaces pair ${holder.name} has a production or repository scope`);
  }
  if (!SPACES_BUCKET_LIVENESS_KINDS.includes(holder.liveness.kind)) return;
  for (const other of byName.values()) {
    if (other !== holder && other.liveness?.bucket === holder.liveness.bucket && reachesProduction(other)) {
      errors.push(`${label}: bucket ${holder.liveness.bucket} is also used by production-scoped ${other.name}`);
    }
  }
}

// Every inventory name in exactly one tier: the agent tier in its listed
// order, then CI/deploy-only in inventory order.
export function credentialTiers(inventory) {
  const agent = (inventory.agentTier?.keys ?? []).map((key) => key.name);
  return { agent, ciDeployOnly: inventory.entries.map((entry) => entry.name).filter((name) => !agent.includes(name)) };
}

function validateEntry(entry, label, knownScopes, errors) {
  const scope = entry.scope;
  if (
    !(scope === REPOSITORY_SCOPE) &&
    !(Array.isArray(scope) && scope.every((member) => knownScopes.has(member)) && new Set(scope).size === scope.length)
  ) {
    errors.push(`${label}: scope must be "repository" or a list of inventoried environments`);
  }
  if (entry.valueGroups !== undefined) {
    const members = normalizedScope(scope);
    const groups = entry.valueGroups;
    const flat = Array.isArray(groups) ? groups.flat() : [];
    if (
      !Array.isArray(groups) ||
      groups.some((group) => !Array.isArray(group) || group.length === 0) ||
      new Set(flat).size !== flat.length ||
      !sameMembers(flat, members)
    ) {
      errors.push(`${label}: valueGroups must partition scope without overlap`);
    }
  }
  if (!ENTRY_KINDS.includes(entry.kind)) errors.push(`${label}: kind must be credential or identifier`);
  if (!ROTATION_KINDS.includes(entry.rotation)) {
    errors.push(`${label}: rotation must be one of: ${ROTATION_KINDS.join(", ")}`);
  }
  if ((entry.rotation === "external-owner") !== isPositiveInteger(entry.owner)) {
    errors.push(`${label}: owner issue is required for external-owner rotation and only there`);
  }
  if (entry.providerExpiryDays !== null && !isPositiveInteger(entry.providerExpiryDays)) {
    errors.push(`${label}: providerExpiryDays must be a positive integer or null`);
  }
  if (entry.maxAgeDays !== null && !isPositiveInteger(entry.maxAgeDays)) {
    errors.push(`${label}: maxAgeDays must be a positive integer or null`);
  }
  if (entry.rotation === "on-demand") {
    if (
      entry.kind !== "credential" ||
      !entry.optional ||
      (Array.isArray(scope) && scope.length === 0) ||
      !isPositiveInteger(entry.providerExpiryDays) ||
      entry.maxAgeDays !== null ||
      entry.liveness !== null ||
      entry.proofWorkflows?.length !== 0
    ) {
      errors.push(
        `${label}: on-demand entries need a GitHub scope, optional credential, provider expiry and no renewal checks`,
      );
    }
  } else if (entry.kind === "identifier") {
    if (entry.maxAgeDays !== null || entry.providerExpiryDays !== null) {
      errors.push(`${label}: identifier entries carry no age limit or provider expiry`);
    }
    if (entry.liveness !== null) errors.push(`${label}: identifier entries carry no liveness`);
  } else if (entry.kind === "credential") {
    if (!isPositiveInteger(entry.maxAgeDays)) errors.push(`${label}: credentials need maxAgeDays`);
    else if (entry.rotation === "assisted" && entry.maxAgeDays !== ASSISTED_MAX_AGE_DAYS) {
      errors.push(`${label}: assisted credentials use maxAgeDays ${ASSISTED_MAX_AGE_DAYS}`);
    }
  }
  const liveness = entry.liveness;
  if (liveness !== null) {
    if (
      !plainObject(liveness) ||
      !LIVENESS_KINDS.includes(liveness.kind) ||
      Object.keys(liveness).some((key) => key !== "kind" && key !== "bucket")
    ) {
      errors.push(`${label}: liveness must be null or { kind, bucket? } with a known kind`);
    } else if (SPACES_BUCKET_LIVENESS_KINDS.includes(liveness.kind) !== (liveness.bucket !== undefined)) {
      errors.push(`${label}: liveness bucket is required for spaces-bucket or spaces-bucket-bundle and only there`);
    } else if (liveness.bucket !== undefined && !BUCKET_NAME.test(liveness.bucket)) {
      errors.push(`${label}: liveness bucket is not a bucket name`);
    }
  }
  if (
    !Array.isArray(entry.pairedWith) ||
    entry.pairedWith.some((name) => typeof name !== "string" || name === entry.name) ||
    new Set(entry.pairedWith).size !== entry.pairedWith.length
  ) {
    errors.push(`${label}: pairedWith must list other secret names`);
  } else if (liveness?.kind === "spaces-bucket-bundle" && entry.pairedWith.length > 0) {
    errors.push(`${label}: a Spaces bundle contains both values and cannot have pairedWith partners`);
  }
  if (
    !Array.isArray(entry.proofWorkflows) ||
    entry.proofWorkflows.some((file) => typeof file !== "string" || !WORKFLOW_FILE.test(file)) ||
    new Set(entry.proofWorkflows).size !== entry.proofWorkflows.length
  ) {
    errors.push(`${label}: proofWorkflows must list workflow file names`);
  }
  if (entry.optional !== undefined && entry.optional !== true) errors.push(`${label}: optional may only be true`);
}

// Scans workflow and composite-action sources ({ file, source }) for secret
// references. Index syntax hides the name from every static check, so it is
// rejected outright.
export function checkInventoryAgainstWorkflowSources(inventory, files) {
  const errors = [];
  const referencing = new Map();
  for (const { file, source } of files) {
    source.split(/\r?\n/).forEach((line, index) => {
      if (SECRET_INDEX.test(line)) errors.push(`${file}:${index + 1}: secrets[...] index syntax is not allowed`);
    });
    for (const match of source.matchAll(SECRET_REFERENCE)) {
      const name = match[1];
      if (IMPLICIT_SECRETS.has(name)) continue;
      if (!referencing.has(name)) referencing.set(name, new Set());
      referencing.get(name).add(file);
    }
  }
  for (const [name, referencedBy] of [...referencing].sort(([left], [right]) => left.localeCompare(right))) {
    const entry = inventory.byName.get(name);
    const files = [...referencedBy].sort().join(", ");
    if (!entry) {
      errors.push(`${name}: referenced by ${files} but has no credential inventory entry`);
    } else if (entry.scope.length === 0) {
      errors.push(`${name}: agent-only entries cannot be referenced by ${files}`);
    }
  }
  for (const entry of inventory.entries) {
    if (entry.optional && !referencing.has(entry.name)) {
      errors.push(`${entry.name}: optional entries are for referenced names, but no workflow references it`);
    }
    for (const workflow of entry.proofWorkflows) {
      if (!referencing.get(entry.name)?.has(`.github/workflows/${workflow}`)) {
        errors.push(`${entry.name}: proof workflow ${workflow} does not reference this secret`);
      }
    }
  }
  return errors;
}

export function readWorkflowSources(root) {
  const files = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
        files.push({ file: relative(root, path).split("\\").join("/"), source: readFileSync(path, "utf8") });
      }
    }
  };
  for (const scanned of SCANNED_ROOTS) walk(resolve(root, scanned));
  return files.sort((left, right) => left.file.localeCompare(right.file));
}

export function loadCredentialInventory(root = process.cwd()) {
  let value;
  try {
    value = JSON.parse(readFileSync(resolve(root, CREDENTIAL_INVENTORY_PATH), "utf8"));
  } catch {
    throw new Error(`${CREDENTIAL_INVENTORY_PATH} is missing or not valid JSON`);
  }
  const { errors, inventory } = validateCredentialInventory(value);
  if (errors.length > 0) throw new Error(`Credential inventory is invalid: ${errors.join("; ")}`);
  return inventory;
}

// The repository check run by test:scripts: a valid inventory that names every
// secret the workflows and actions reference.
export function checkCredentialInventory(root = process.cwd()) {
  let value;
  try {
    value = JSON.parse(readFileSync(resolve(root, CREDENTIAL_INVENTORY_PATH), "utf8"));
  } catch {
    return [`${CREDENTIAL_INVENTORY_PATH} is missing or not valid JSON`];
  }
  const { errors, inventory } = validateCredentialInventory(value);
  if (!inventory) return errors;
  return checkInventoryAgainstWorkflowSources(inventory, readWorkflowSources(root));
}

// `tiers` prints each tier's names, one per line under its heading. The
// inventory holds no values, so nothing else can be printed.
function main(argv) {
  if (argv.length !== 1 || argv[0] !== "tiers") {
    process.stderr.write("usage: credential-inventory.mjs tiers\n");
    return 2;
  }
  let inventory;
  try {
    inventory = loadCredentialInventory();
  } catch (error) {
    process.stderr.write(`credential-inventory: ${error.message}\n`);
    return 1;
  }
  const { agent, ciDeployOnly } = credentialTiers(inventory);
  const project = inventory.agentTier ? `Bitwarden project ${inventory.agentTier.project}` : "no agentTier";
  const lines = [
    `Agent tier (${project}), ${agent.length} names:`,
    ...agent.map((name) => `  ${name}`),
    `CI/deploy-only, ${ciDeployOnly.length} names:`,
    ...ciDeployOnly.map((name) => `  ${name}`),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
