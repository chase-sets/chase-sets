import { createHash } from "node:crypto";
import { SNAPSHOT_AGE_MEMBER_ID } from "./snapshot-age";
export type DriftGenerationMember = Readonly<{
  identity: string;
  kind: "foreign-edit" | "structural" | "repairable" | "source-unavailable";
  expectedFingerprint: string | null;
  observedFingerprint: string | null;
  settlement: "open" | "accepted" | "recovered";
  decisionRevision: number;
  recoveryRequested: boolean;
}>;
export type RetainedDriftGeneration = Readonly<{
  generation: number;
  fingerprint: string;
  members: readonly DriftGenerationMember[];
  resolution: "handled-on-channel" | "recovered-automatically" | null;
}>;

export function decodeRetainedDriftGeneration(value: unknown): RetainedDriftGeneration | null {
  if (value === null) return null;
  const row = closed(value, ["generation", "fingerprint", "members", "resolution"]);
  if (
    typeof row.generation !== "number" ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 1 ||
    !Array.isArray(row.members) ||
    (row.resolution !== null && row.resolution !== "handled-on-channel" && row.resolution !== "recovered-automatically")
  )
    invalid();
  const members = row.members.map(decodeDriftGenerationMember);
  const result: RetainedDriftGeneration = {
    generation: row.generation,
    fingerprint: digest(row.fingerprint),
    members,
    resolution: row.resolution,
  };
  if (
    (result.members.length === 0 && result.resolution !== "recovered-automatically") ||
    new Set(result.members.map((member) => member.identity)).size !== result.members.length ||
    result.fingerprint !== generationFingerprint(result.generation, result.members)
  ) {
    throw new Error("Channel drift generation membership does not match its fingerprint.");
  }
  if (
    result.resolution !== null &&
    (members.some((member) => member.settlement === "open") ||
      (result.resolution === "handled-on-channel" &&
        members.some(
          (member) => member.kind !== "foreign-edit" || member.settlement !== "accepted" || member.recoveryRequested,
        )))
  )
    invalid();
  return result;
}

function decodeDriftGenerationMember(value: unknown): DriftGenerationMember {
  const member = closed(value, [
    "identity",
    "kind",
    "expectedFingerprint",
    "observedFingerprint",
    "settlement",
    "decisionRevision",
    "recoveryRequested",
  ]);
  if (
    typeof member.identity !== "string" ||
    member.identity.length < 1 ||
    member.identity.length > 512 ||
    (member.kind !== "foreign-edit" &&
      member.kind !== "structural" &&
      member.kind !== "repairable" &&
      member.kind !== "source-unavailable") ||
    (member.settlement !== "open" && member.settlement !== "accepted" && member.settlement !== "recovered") ||
    typeof member.decisionRevision !== "number" ||
    !Number.isSafeInteger(member.decisionRevision) ||
    member.decisionRevision < 0 ||
    typeof member.recoveryRequested !== "boolean"
  )
    invalid();
  return {
    identity: member.identity,
    kind: member.kind,
    settlement: member.settlement,
    expectedFingerprint: member.expectedFingerprint === null ? null : digest(member.expectedFingerprint),
    observedFingerprint: member.observedFingerprint === null ? null : digest(member.observedFingerprint),
    decisionRevision: member.decisionRevision,
    recoveryRequested: member.recoveryRequested,
  };
}

/** Part of what a run changed in the members it was handed. A run with many changes records several of these. */
export type DriftMemberChanges = Readonly<{
  members: readonly DriftGenerationMember[];
  removed: readonly string[];
}>;

/** What changed between two generations, in parts whose JSON stays under `maxBytes` each. */
export function driftMemberChanges(
  previous: RetainedDriftGeneration | null,
  next: RetainedDriftGeneration,
  maxBytes: number,
): readonly DriftMemberChanges[] {
  const before = new Map(previous?.members.map((member) => [member.identity, member]));
  const kept = new Set(next.members.map((member) => member.identity));
  const parts: { members: DriftGenerationMember[]; removed: string[] }[] = [];
  let bytes = 0;
  const partFor = (value: unknown) => {
    const size = Buffer.byteLength(JSON.stringify(value), "utf8") + 1;
    if (parts.length === 0 || bytes + size > maxBytes) {
      parts.push({ members: [], removed: [] });
      bytes = 0;
    }
    bytes += size;
    return parts.at(-1)!;
  };
  for (const identity of before.keys()) if (!kept.has(identity)) partFor(identity).removed.push(identity);
  for (const member of next.members)
    if (!sameMember(before.get(member.identity), member)) partFor(member).members.push(member);
  return parts;
}

/** The members after one part of a run's changes, or an error when the part does not fit the members before it. */
export function applyDriftMemberChanges(
  members: readonly DriftGenerationMember[],
  changes: Readonly<{ members: unknown; removed: unknown }>,
): readonly DriftGenerationMember[] {
  if (!Array.isArray(changes.members) || !Array.isArray(changes.removed)) invalid();
  const after = new Map(members.map((member) => [member.identity, member]));
  for (const identity of changes.removed) if (!after.delete(identity)) invalid();
  for (const member of changes.members.map(decodeDriftGenerationMember)) after.set(member.identity, member);
  return inIdentityOrder([...after.values()]);
}

/** One order for members rebuilt from their changes, whatever order they were recorded in. */
export function inIdentityOrder(members: readonly DriftGenerationMember[]): readonly DriftGenerationMember[] {
  return [...members].sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
}

function sameMember(a: DriftGenerationMember | undefined, b: DriftGenerationMember): boolean {
  return (
    a !== undefined &&
    a.identity === b.identity &&
    a.kind === b.kind &&
    a.settlement === b.settlement &&
    a.expectedFingerprint === b.expectedFingerprint &&
    a.observedFingerprint === b.observedFingerprint &&
    a.decisionRevision === b.decisionRevision &&
    a.recoveryRequested === b.recoveryRequested
  );
}

function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) invalid();
  return record;
}
function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) invalid();
  return value;
}
function invalid(): never {
  throw new Error("Invalid retained channel drift generation.");
}

export function retainDriftGeneration(
  previous: RetainedDriftGeneration | null,
  observed: readonly DriftGenerationMember[],
  clean: boolean,
  listingOnly = false,
): RetainedDriftGeneration | null {
  if (listingOnly) observed = observed.filter((member) => member.identity !== "source:sales");
  if (listingOnly && previous?.members.some((member) => member.identity === "source:sales")) {
    const members = previous.members.filter((member) => member.identity !== "source:sales");
    previous = { ...previous, members, fingerprint: generationFingerprint(previous.generation, members) };
  }
  const open = observed.filter((member) => member.settlement === "open");
  const previousMembers = new Map(previous?.members.map((member) => [member.identity, member]));
  const currentMembers = new Map(observed.map((member) => [member.identity, member]));
  const changed = open.some((member) => {
    const prior = previousMembers.get(member.identity);
    return (
      !prior ||
      prior.settlement === "recovered" ||
      prior.expectedFingerprint !== member.expectedFingerprint ||
      prior.observedFingerprint !== member.observedFingerprint
    );
  });
  if (open.length > 0 && (!previous || previous.resolution !== null || changed)) {
    const generation = (previous?.generation ?? 0) + 1;
    const members = [...open].sort((a, b) => a.identity.localeCompare(b.identity));
    return { generation, fingerprint: generationFingerprint(generation, members), members, resolution: null };
  }
  if (!previous || previous.resolution !== null) return previous;
  const members = previous.members
    .map((member) => {
      const current = currentMembers.get(member.identity);
      if (!current) return clean === true ? { ...member, settlement: "recovered" as const } : member;
      const accepted =
        member.kind === "foreign-edit" &&
        current.settlement === "accepted" &&
        member.expectedFingerprint === current.expectedFingerprint &&
        member.observedFingerprint === current.observedFingerprint;
      return {
        ...member,
        recoveryRequested: member.recoveryRequested || current.recoveryRequested,
        settlement: accepted
          ? ("accepted" as const)
          : current.settlement === "recovered"
            ? ("recovered" as const)
            : ("open" as const),
      };
    })
    .filter((member) => member.identity !== SNAPSHOT_AGE_MEMBER_ID || member.settlement !== "recovered");
  const settled = clean && members.every((member) => member.settlement !== "open");
  return {
    ...previous,
    members,
    fingerprint: generationFingerprint(previous.generation, members),
    resolution: !settled
      ? null
      : members.length > 0 &&
          members.every(
            (member) => member.kind === "foreign-edit" && member.settlement === "accepted" && !member.recoveryRequested,
          )
        ? "handled-on-channel"
        : "recovered-automatically",
  };
}

/** Open listing differences kept for the seller at once. The rest are counted and take their turn as these close. */
const OPEN_LISTING_DIFFERENCES_KEPT = 5_000;

/** Decides which open listing differences a run keeps: those the seller already has first, then new ones while they fit. */
export function openListingDifferenceKeeper(
  previous: RetainedDriftGeneration | null,
  limit = OPEN_LISTING_DIFFERENCES_KEPT,
): (identity: string) => boolean {
  const kept = new Set(
    previous?.members
      .filter((member) => member.identity.startsWith("listing:") && member.settlement === "open")
      .map((member) => member.identity),
  );
  let room = limit - kept.size;
  return (identity) => kept.has(identity) || room-- > 0;
}

function generationFingerprint(generation: number, members: readonly DriftGenerationMember[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        generation,
        [...members]
          .sort((a, b) => a.identity.localeCompare(b.identity))
          .map(({ identity, kind, expectedFingerprint, observedFingerprint }) => [
            identity,
            kind,
            expectedFingerprint,
            observedFingerprint,
          ]),
      ]),
    )
    .digest("hex");
}
