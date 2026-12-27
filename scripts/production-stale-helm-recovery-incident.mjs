import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const INCIDENT_PATH = ".github/deployment/production-stale-helm-recovery.json";
const schemaVersion = "production-stale-helm-recovery-incident/v1";
const digest = /^sha256:[0-9a-f]{64}$/;
const isRevision = (value) => Number.isSafeInteger(value) && value > 0;
const matches = (pattern) => (value) => typeof value === "string" && pattern.test(value);

// Everything an operator may not choose at dispatch. A reviewed pull request supplies all of it.
const incidentFields = {
  issueNumber: isRevision,
  sourceRevision: isRevision,
  sourceDescription: matches(/^(?:Install complete|Upgrade complete|Rollback to [1-9][0-9]*)$/),
  pendingRevision: isRevision,
  pendingStatus: (value) => value === "pending-upgrade" || value === "pending-rollback",
  markerCommit: matches(/^[0-9a-f]{40}$/),
  releaseTag: matches(/^release-[0-9]{14}-[0-9a-f]{8}(?:-[0-9]+)?$/),
  ociIndexDigest: matches(digest),
  platformDigest: matches(digest),
};

function requireExactKeys(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) {
    throw new Error(`${label} must contain exactly ${keys.join(", ")}.`);
  }
}

export function validateIncidentRecord(record) {
  requireExactKeys(record, ["schemaVersion", "incident"], "Stale Helm recovery record");
  if (record.schemaVersion !== schemaVersion) throw new Error(`Stale Helm recovery record must use ${schemaVersion}.`);
  const { incident } = record;
  if (incident === null) return null;
  requireExactKeys(incident, Object.keys(incidentFields), "Stale Helm recovery incident");
  for (const [field, isValid] of Object.entries(incidentFields)) {
    if (!isValid(incident[field])) throw new Error(`Stale Helm recovery incident ${field} is invalid.`);
  }
  if (incident.releaseTag.split("-")[2] !== incident.markerCommit.slice(0, 8)) {
    throw new Error("Stale Helm recovery incident releaseTag does not name markerCommit.");
  }
  const distance = incident.pendingStatus === "pending-rollback" ? 2 : 1;
  if (incident.pendingRevision !== incident.sourceRevision + distance) {
    throw new Error(
      `Stale Helm recovery incident pendingRevision must be sourceRevision + ${distance} for ${incident.pendingStatus}.`,
    );
  }
  return incident;
}

export function confirmationFor(incident) {
  return `recover issue ${incident.issueNumber} stale ${incident.pendingStatus}`;
}

export function admitIncident(record, { confirm, incidentReference, ref }) {
  const incident = validateIncidentRecord(record);
  if (!incident) throw new Error(`No reviewed stale Helm recovery is open in ${INCIDENT_PATH}.`);
  if (ref !== "refs/heads/main") throw new Error("Stale Helm recovery runs only from main.");
  if (confirm !== confirmationFor(incident)) {
    throw new Error(`Stale Helm recovery needs the exact confirmation "${confirmationFor(incident)}".`);
  }
  if (incidentReference !== `https://github.com/chase-sets/chase-sets/issues/${incident.issueNumber}`) {
    throw new Error("Stale Helm recovery needs the URL of the reviewed incident issue.");
  }
  return {
    issue_number: incident.issueNumber,
    source_revision: incident.sourceRevision,
    source_description: incident.sourceDescription,
    pending_revision: incident.pendingRevision,
    pending_status: incident.pendingStatus,
    pending_description:
      incident.pendingStatus === "pending-rollback" ? `Rollback to ${incident.sourceRevision}` : "Preparing upgrade",
    marker_commit: incident.markerCommit,
    release_tag: incident.releaseTag,
    oci_index_digest: incident.ociIndexDigest,
    platform_digest: incident.platformDigest,
  };
}

function main(env) {
  const admitted = admitIncident(JSON.parse(readFileSync(INCIDENT_PATH, "utf8")), {
    confirm: env.RECOVERY_CONFIRM,
    incidentReference: env.RECOVERY_INCIDENT_REFERENCE,
    ref: env.GITHUB_REF,
  });
  const lines = Object.entries(admitted).map(([name, value]) => `${name}=${value}\n`);
  appendFileSync(env.GITHUB_OUTPUT, lines.join(""));
  console.log(`Admitted the reviewed stale Helm recovery for issue ${admitted.issue_number}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
