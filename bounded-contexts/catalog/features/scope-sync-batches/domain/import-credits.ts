/** An import that a batch is about to ask a paid provider for. What is not known refuses it. */
export type BatchImportCredits = Readonly<{
  /** The requests it takes: the larger of what is counted now and what the operator confirmed. */
  needs: number | null;
  /** The requests the operator allowed the batch. */
  limit: number;
  /** The requests the batch's imports took or may take so far. */
  asked: number | null;
  /** What the month still has for the batch, without this import. */
  left: number | null;
}>;

const costUnknown =
  "How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch.";
const askedUnknown = "How many Scrydex requests this batch has made is not known.";
const monthUnknown = "How many Scrydex credits are left this month is not known. Preview the batch again to read them.";
export const notConfirmed =
  "The set's sources changed after this batch was confirmed. Confirm a new batch to ask Scrydex.";

/** Why the import may not be asked for, in words for the operator, or null when it may. */
export function batchImportRefusal({ needs, limit, asked, left }: BatchImportCredits): string | null {
  if (needs === null) return costUnknown;
  if (asked === null) return askedUnknown;
  if (asked + needs > limit)
    return `This import takes ${needs} Scrydex requests. The batch may make ${limit} and has used ${asked}.`;
  if (left === null) return monthUnknown;
  if (left < needs) return `This import takes ${needs} Scrydex requests, and ${Math.max(0, left)} are left this month.`;
  return null;
}

const overLimit =
  /^This import takes \d+ Scrydex requests(?:\. The batch may make \d+ and has used \d+|, and \d+ are left this month)\.$/;

/** Whether a stored reason is one of `batchImportRefusal` or `notConfirmed`: the provider was not asked, so it did not fail either. */
export function isBatchImportRefusal(reason: string | null | undefined): boolean {
  return (
    !!reason && ([costUnknown, askedUnknown, monthUnknown, notConfirmed].includes(reason) || overLimit.test(reason))
  );
}
