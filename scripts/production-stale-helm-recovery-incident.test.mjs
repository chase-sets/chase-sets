import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  INCIDENT_PATH,
  admitIncident,
  confirmationFor,
  validateIncidentRecord,
} from "./production-stale-helm-recovery-incident.mjs";

const incident = {
  issueNumber: 9001,
  sourceRevision: 801,
  sourceDescription: "Upgrade complete",
  pendingRevision: 802,
  pendingStatus: "pending-upgrade",
  markerCommit: "a".repeat(40),
  releaseTag: "release-20261224100000-aaaaaaaa-51600000000",
  ociIndexDigest: `sha256:${"b".repeat(64)}`,
  platformDigest: `sha256:${"c".repeat(64)}`,
};
const record = (changes = {}) => ({
  schemaVersion: "production-stale-helm-recovery-incident/v1",
  incident: { ...incident, ...changes },
});
const dispatch = {
  confirm: "recover issue 9001 stale pending-upgrade",
  incidentReference: "https://github.com/chase-sets/chase-sets/issues/9001",
  ref: "refs/heads/main",
};
const script = resolve("scripts/production-stale-helm-recovery-incident.mjs");

describe("reviewed production stale Helm recovery incident", () => {
  it("keeps the checked-in record valid", () => {
    expect(() => validateIncidentRecord(JSON.parse(readFileSync(INCIDENT_PATH, "utf8")))).not.toThrow();
  });

  it("admits a confirmed incident and derives what Helm fixes", () => {
    expect(admitIncident(record(), dispatch)).toEqual({
      issue_number: 9001,
      source_revision: 801,
      source_description: "Upgrade complete",
      pending_revision: 802,
      pending_status: "pending-upgrade",
      pending_description: "Preparing upgrade",
      marker_commit: incident.markerCommit,
      release_tag: incident.releaseTag,
      oci_index_digest: incident.ociIndexDigest,
      platform_digest: incident.platformDigest,
    });
    const rollback = record({ pendingRevision: 803, pendingStatus: "pending-rollback" });
    expect(confirmationFor(rollback.incident)).toBe("recover issue 9001 stale pending-rollback");
    expect(
      admitIncident(rollback, { ...dispatch, confirm: confirmationFor(rollback.incident) }).pending_description,
    ).toBe("Rollback to 801");
  });

  it.each([
    ["no open incident", { ...record(), incident: null }, {}, "No reviewed stale Helm recovery is open"],
    ["another ref", record(), { ref: "refs/heads/codex/x" }, "only from main"],
    ["another confirmation", record(), { confirm: "recover issue 9001" }, "exact confirmation"],
    ["another issue", record(), { incidentReference: `${dispatch.incidentReference}0` }, "reviewed incident issue"],
  ])("refuses %s", (_label, candidate, changes, reason) => {
    expect(() => admitIncident(candidate, { ...dispatch, ...changes })).toThrow(reason);
  });

  it.each([
    ["schemaVersion", { ...record(), schemaVersion: "v2" }],
    ["an extra member", { ...record(), force: true }],
    ["an extra incident field", record({ skipCensus: true })],
    ["a missing incident field", record({ markerCommit: undefined })],
    ["a revision given as text", record({ sourceRevision: "801" })],
    ["another pending state", record({ pendingStatus: "pending-install" })],
    ["a failed source", record({ sourceDescription: "Upgrade failed" })],
    ["an output injected through a description", record({ sourceDescription: "Upgrade complete\npending_revision=1" })],
    ["an output injected through a tag", record({ releaseTag: `${incident.releaseTag}\nmarker_commit=x` })],
    ["a tag of another commit", record({ releaseTag: "release-20261224100000-bbbbbbbb-51600000000" })],
    ["a short marker", record({ markerCommit: "aaaaaaaa" })],
    ["an unpinned digest", record({ platformDigest: "latest" })],
    ["a pending upgrade that is not next", record({ pendingRevision: 803 })],
    ["a pending rollback without its failed upgrade", record({ pendingStatus: "pending-rollback" })],
  ])("rejects a record with %s", (_label, candidate) => {
    expect(() => validateIncidentRecord(candidate)).toThrow("Stale Helm recovery");
  });

  it("writes every output the workflow passes on, and nothing after a refusal", () => {
    const root = mkdtempSync(join(tmpdir(), "stale-helm-incident-"));
    try {
      const output = join(root, "output");
      mkdirSync(join(root, dirname(INCIDENT_PATH)), { recursive: true });
      const run = (candidate) => {
        writeFileSync(join(root, INCIDENT_PATH), JSON.stringify(candidate));
        writeFileSync(output, "");
        const { status } = spawnSync(process.execPath, [script], {
          cwd: root,
          env: {
            ...process.env,
            GITHUB_OUTPUT: output,
            GITHUB_REF: dispatch.ref,
            RECOVERY_CONFIRM: dispatch.confirm,
            RECOVERY_INCIDENT_REFERENCE: dispatch.incidentReference,
          },
        });
        return { status, output: readFileSync(output, "utf8") };
      };
      const { jobs } = parse(readFileSync(".github/workflows/platform-production-stale-helm-recovery.yml", "utf8"));
      const admitted = run(record());
      expect(admitted.status).toBe(0);
      expect(
        admitted.output
          .trim()
          .split("\n")
          .map((line) => line.split("=")[0])
          .sort(),
      ).toEqual(Object.keys(jobs["refuse-unconfirmed"].outputs).sort());
      expect(run({ ...record(), incident: null })).toEqual({ status: 1, output: "" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
