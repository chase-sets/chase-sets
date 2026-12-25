# Google Merchant client

Asks Google Merchant what `../index.ts` asks it: to insert, change or delete a product
input, or what became of a product. It is for a native port of Discovery's Google Shopping
lanes. No host uses it yet.

## Who may send

A host names the account once, with `keep`, before the first pass that needs it:

- `Merchant::off()` while `GOOGLE_MERCHANT_SYNC_ENABLED` is off. Every question is refused
  with `google_merchant_sync_disabled`, unasked.
- `Merchant::dry_run` while `GOOGLE_MERCHANT_DRY_RUN` is on. It is not given the
  credential, so there is nothing to send with. A live job gets no client and fails.
- `Merchant::live` otherwise. A dry-run job still gets a client that cannot send.

This crate only checks that a request can carry the settings. **The host has to keep every
check of `../config.ts`**, above all that a live account comes with a real
`GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE`.

An answer never holds the key, a token, the names of the account, data source and secret,
or what the sign-in endpoint wrote beside its error code. This crate logs nothing. The
incumbent logs the outcome of each question.

## Differences from the incumbent

- A request may take ten seconds. The incumbent sets no limit. One that takes longer fails
  its row, as a lost connection does, and is not sent again: only a refusal that may pass
  is, up to three times in all. A question takes 40.75 seconds at most (`LONGEST`).
- A redirect is a refusal. The incumbent follows it.
- A reply of more than 1 MiB is refused.
- A token is kept for the whole process, until five minutes before it ends or a request is
  refused with 401. The incumbent signs in again for every job.
- An `expires_in` that is not a whole number counts as none left, so the next question
  signs in again.
- Of a refused sign-in the row says the error code. The incumbent also copies the
  description, which can name the service account.
- A credential, account or address that no request could use is refused when the host
  names it. The incumbent starts, and then fails each row.
- The credential's key has to be PKCS#8 (`BEGIN PRIVATE KEY`), which is what Google
  issues, and its addresses HTTPS. Plain HTTP is taken from the same machine only.
- Three messages differ: of a payload without a price, of a sign-in reply that is cut
  off, and of a refusal that says nothing under a status phrase of its own.
- The fields of a body come in another order.

## Evidence

The crate's tests ask a server on the same machine. They do not run the incumbent's client:
the lanes' parity spec has to compare each request and sign-in with its.

Before a cutover, confirm that the worker's pods reach `merchantapi.googleapis.com` and
`oauth2.googleapis.com` directly, since this client uses no proxy.
