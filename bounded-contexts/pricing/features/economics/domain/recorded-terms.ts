/** The record of Commercial Terms that a price waits for, in the words the worker logs. */
export type TermsWaitReason = "account-terms" | "fee-document";

/** Commercial Terms cannot say yet what the seller is charged. A later try can, so nothing is priced without it. */
export class TermsNotRecordedError extends Error {
  public constructor(public readonly reason: TermsWaitReason) {
    super(`Commercial Terms has no record to price from yet: ${reason}.`);
    this.name = "TermsNotRecordedError";
  }
}
