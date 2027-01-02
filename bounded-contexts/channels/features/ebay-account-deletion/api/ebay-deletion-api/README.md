# eBay account deletion, natively

What eBay tells us when one of its users closes their account, and what our staff may ask about it, answered by the
platform API's native host (`deployables/platform-api/native`). It is the mount `ebay-account-deletion`. Staging
alone names it in `PLATFORM_API_NATIVE_CONTEXTS`. Everywhere else the TypeScript API goes on answering all four.

| Route                                                            | Who calls it                          |
| ---------------------------------------------------------------- | ------------------------------------- |
| `GET /api/channels-webhooks/ebay/account-deletion`               | eBay, to see that the address is ours |
| `POST /api/channels-webhooks/ebay/account-deletion`              | eBay, with a notice                   |
| `POST /api/channels/staff/ebay-account-deletion/lookup`          | Staff with `support.platform.manage`  |
| `GET /api/channels/staff/ebay-account-deletion/subject-data-count` | The same                              |

It follows `route.ts`, `signature.ts`, `runtime.ts` and `staff-route.ts` beside it and `read-model/key-names.ts`, which
`src/incumbent_tests.rs` pins.

1. **The address.** eBay sends one `challenge_code` and gets the SHA-256 of it, the verification token and the address.
2. **A notice** counts with eBay's signature. Its header names a key, which the host asks eBay for with the deployment's
   own application and keeps for an hour, 128 of them at most. What eBay signs is the body as `JSON.stringify` writes it.
   A notice that is not signed by eBay is 412, whatever else is wrong with it.
   Notices that wait for the same key share one request. It may take 5 seconds and 64 KiB. Once begun it goes on without
   the one who asked, so that the key and the token are kept for the next notice.
   A name eBay has no key for is not asked about again for ten minutes, 128 such names at most. In a minute the host asks
   at most five times for all names it does not know together, and five times for each one it knows. A notice that
   cannot be checked for one of these reasons is 503, so that eBay sends it again. The host's memory of keys and of
   names without one ends with its process.
   The names of the last eight keys that signed a notice which was kept are in `channels_ebay_notification_key_names`. A
   host that has just started reads them with the first notice, so it knows those names and asks eBay for the keys. Where
   they cannot be read or kept, a notice is taken all the same.
3. **A receipt** is kept for 30 days: when the notice was made and a fingerprint of the user, with the user's id sealed.
   The same notice again changes nothing and is 200. Another one under its id is 409.
4. **200 only when it is kept.** Without a setting, a key from eBay or the database the answer is 503, so eBay sends the
   notice again.
5. **Staff** look for one user's receipts, at most 32 of them and 64 KiB, and count the connections to eBay's production
   and their credentials that are still here. Like every read, the count waits for what its caller says it just stored.

Acting on a receipt and removing it once it is over are the worker's.

## Where it differs

These go on to the TypeScript API as they came, before anything is stored: `HEAD` on the address, a staff request
without a session or with an `Authorization` header, a lookup over 8 KiB or of unsaid length, a body that is text but no
JSON this host reads, and a notice whose key is on another curve than P-256.

Logs say how each request ended, how far asking eBay got and why a signature was refused, never who a notice is about.

## Settings

| Setting                                    | What it holds                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `EBAY_ACCOUNT_DELETION_ENDPOINT`           | The address as eBay has it. Without it and the token notices are 503               |
| `EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN` | What proves to eBay that it is ours, a secret of 32 to 80 characters               |
| `EBAY_APPLICATION_CLIENT_ID`               | The deployment's application at eBay                                               |
| `EBAY_APPLICATION_CLIENT_SECRET`           | Its secret                                                                         |
| `CHANNELS_CREDENTIAL_KEYRING_JSON`         | The keys that seal, a secret, with `ebay-subject-root-v1` for the fingerprints     |
| `DEPLOYMENT_ENVIRONMENT`                   | Needed beside the application: `production` asks eBay itself, others its sandbox   |
| `EBAY_KEYS_STAND_IN_ORIGIN`                | For tests: a plain HTTP origin on this machine, asked in place of eBay. The host does not start with it where `DEPLOYMENT_ENVIRONMENT` is `production`, `staging` or `preview` |

All but the last are the TypeScript API's. The host does not start with one that cannot be used, or with half a pair.

In the database of Channels the login needs, besides what every wait needs:

- `SELECT, INSERT, UPDATE` on `channels_ebay_account_deletion_receipts`. Nothing is changed: a receipt that is compared
  is locked, which needs the right.
- `SELECT, INSERT, UPDATE, DELETE` on `channels_ebay_notification_key_names`.
- `SELECT` of `connection_id`, `account_id`, `provider_key` and `environment` on `channel_connections` and
  `channels_connection_credentials`, and of `status` on the first.

The pod has to reach `https://api.ebay.com`, or `https://api.sandbox.ebay.com`.

## Proof

`deployables/platform-api/__tests__/native-ebay-account-deletion-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, with a stand-in for eBay and keys made for the test. It calls
no provider. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof).
