# Google Merchant client

Asks Google Merchant what `../index.ts` asks it, for the worker's native jobs: to insert,
change or delete a product input, or what became of a product. Discovery's
[Google Shopping lanes](../../../bounded-contexts/discovery/features/google-shopping-operations/api/sync-job-runner/README.md)
use it.

## Who may send

A host names the account once, with `keep`, before the first pass that needs it:

- `Merchant::off()` while `GOOGLE_MERCHANT_SYNC_ENABLED` is off. Every question is refused
  with `google_merchant_sync_disabled`, unasked.
- `Merchant::dry_run` while `GOOGLE_MERCHANT_DRY_RUN` is on. It is not given the
  credential, so there is nothing to send with. A live job gets no client and fails.
- `Merchant::live` otherwise. It takes an `Approval`, which only a
  `GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE` that `../config.ts` accepts gives,
  so no host can send without one. A dry-run job still gets a client that cannot send.

Both check the settings as `../config.ts` does: the account, data source, feed label and
secret name are there, the country is a code such as `US` and the language one such as
`en` or `en-US`. **One check is the host's own**: a reference that is no record is refused
in dry-run mode too.

An answer never holds the key, a token, the names of the account, data source and secret,
or what the sign-in endpoint wrote beside its error code. This crate logs nothing.

## What it refuses

- A credential, account or address that no request could use, when the host names it.
- A key that is not PKCS#8 (`BEGIN PRIVATE KEY`), which is what Google issues, and an
  address that is not HTTPS. Plain HTTP is taken from the same machine only.
- A redirect, and a reply of more than 1 MiB.

## Differences from the incumbent

- A request may take ten seconds. One that takes longer fails its row, as a lost connection
  does, and is not sent again: only a refusal that may pass is, up to three times in all. A
  question takes 40.75 seconds at most (`LONGEST`).
- A token is kept for the whole process, until five minutes before it ends or a request is
  refused with 401. The incumbent signs in again for every job.
- An `expires_in` that is not a whole number counts as none left, so the next question
  signs in again.
- Three messages differ: of a payload without a price, of a sign-in reply that is cut
  off, and of a refusal that says nothing under a status phrase of its own.
- The fields of a body come in another order.
- The incumbent logs the outcome of each question.

## Evidence

The crate's tests ask a server on the same machine. The parity spec of the lanes compares
every request with the incumbent's: its address, authorization, content type and body, and
each sign-in with its signature. It also checks that none of the names above is stored.

Before a cutover, confirm that the worker's pods reach `merchantapi.googleapis.com` and
`oauth2.googleapis.com` directly, since this client uses no proxy.
