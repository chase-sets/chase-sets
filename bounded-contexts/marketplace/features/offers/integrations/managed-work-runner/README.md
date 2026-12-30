# Marketplace managed offer work runner

Two scheduled jobs of the worker, ported from `../managed-work.ts` and what it calls in `../../api/runtime.ts` and
`../../api/managed-authority.ts`.

- `marketplace.managed-offer-work` is due every second. It claims the next piece of work for a minute, takes up to a
  hundred submitted offers on the work's Product, and brings each to the price its buyer's policy asks for at the
  current Market Price. An offer that stands at that price without a current record of it gets the record alone, because
  sellers cannot accept it before. An offer whose price cannot be used is held, with the reason, once for each reason
  and consent.
- `marketplace.managed-offer-recovery` is due every minute. It asks for work on every managed offer's Product, a
  hundred offers at a time, and waits until one page's work is done before it asks for the next.

The work binds Marketplace and Pricing (`FURTHER`), the recovery Marketplace alone.

Each offer is written in a transaction of its own, which locks the policy it applied and the claim it works under and
fails if either has moved. So a pass that ends early keeps the offers before the failure, and the work is claimed again
once its minute is over. The operation id names the work and the offer, so an offer already evaluated is skipped then.

## What differs from the incumbent

- The incumbent reads and prices the whole page before it writes the first offer. Here each offer is read, evaluated
  and written in turn, so an offer that cannot be read ends the pass with the ones before it written.
- The Market Price is read once for the page, as there, but each offer is evaluated at its own time.
- An accepted offer is left alone without checking its evidence snapshot. The incumbent checks it first and throws if
  it does not read.
- Halfway through its time a pass stops taking offers and records how far it came, so the work goes on after that
  offer. If it had taken none yet, it records nothing and the work is claimed again once its minute is over. The
  incumbent has no limit of its own.
- Work whose Product is not that of an offer it took is refused. The page says it is, so the two can differ only while
  the offer projection is wrong.
- A claim, or the last record of the work, that meets another writer fails the pass. The incumbent counts a claim lost
  that way as nothing done.
- Work whose last fact is available from a time that only a JavaScript engine could read counts as due, because the
  projection already found it due.
- A `freshUntil` in an earlier evaluation or in the buyer's consent that is not text, or that only a JavaScript engine
  could read, counts as ended, so the offer is recorded at its price once more.
- A Market Price dated outside the years 0 to 9999 fails the pass, where the incumbent holds the offer.
- The recovery runs in one transaction, with its cursor locked.
