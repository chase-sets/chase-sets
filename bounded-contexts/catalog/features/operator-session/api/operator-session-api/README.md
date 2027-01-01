# Operator session API

The four routes that make, show and end the grant an operator pairs the browser extension with, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript routes stay, and answer
until `PLATFORM_API_NATIVE_CONTEXTS` names `operator-session`, as staging and previews do. Both write the same rows under
the same lock, so requests may be split between them.

| Route | Who | What |
| --- | --- | --- |
| `GET /api/catalog/operator-session` | a platform administrator with `catalog.view` | the grant there is, or the last one there was, without the grant itself |
| `POST /api/catalog/operator-session/grant` | a platform administrator with `catalog.manage` | a new grant in place of the last one |
| `DELETE /api/catalog/operator-session` | a platform administrator with `catalog.manage` | ends the grant there is |
| `DELETE /api/public/catalog/operator-session/grant` | whoever brings the grant as a bearer token | ends that grant |

The host relays everything else under `/api/public/catalog/operator-session`: what the extension is to look at
next, and what it sends of it.

None of these routes, native or not, asks another server for anything. What the extension reads of a provider's
pages it reads in the operator's own browser, and sends it to the routes that stay with the TypeScript API.

## What it refuses and what it keeps

1. Every answer of these routes has `Cache-Control: no-store`, a refusal too. The handler therefore looks for the
   session and the permission itself.
2. A change comes from a page of the host it is sent to: `Origin` is the address the request was sent to, and
   `Sec-Fetch-Site` is not `cross-site`. Otherwise it is 403 `forbidden`. A proxy in front is believed about that
   address only with `CHASE_SETS_TRUST_FORWARDED_HEADERS`. A host with a character that no name or address of a
   host has is never the same. The host turns a change from another site's page away before that, as on every route:
   403 with its own words, and `private, no-cache`. That is one with `Sec-Fetch-Site` other than `same-origin` or
   `none`, or without it and with another `Origin`. The TypeScript API refuses here only `cross-site`, and does not
   look at it where the extension ends its grant. The extension calls from its service worker and has the right to
   read this host, so its browser is to say `none`.
3. A change needs a sign-in of the last ten minutes, or is 400 `step_up_required`. Agents have none.
4. A grant is 32 random bytes, told once. Only its SHA-256 is stored. It ends after 30 days without use, and at
   most one is alive.
5. Whoever makes one must operate the platform by the events of their membership in Identity, not only by the
   role their session has. That is asked while the lock is held. When the events cannot be read, or there are
   none, the answer is 503 `authority-unavailable` and the grant there is stays.
6. One request at a time has the lock `84518450`, whichever process it is in. One that waits 5 seconds is 503
   `custody-unavailable`, and so is one whose statement or commit failed. After a failed commit nobody knows
   whether it was stored. A grant that was made then is known to nobody, and the next one replaces it.
7. In each process, 120 requests a minute, 4 at once, and 6 a minute with one grant. More are 429 `rate-limited`
   with `Retry-After`. A request without a grant, or with one that nobody has or that was ended, is refused
   before that and takes none of the 120 or the 4. One left alone for too long is refused only under the lock, because whoever has the lock may
   be renewing it.
8. A change has no body. Anything in it is 400 `invalid-request`, and one that does not end in 5 seconds is 408.
9. `HEAD` is the read without its body. The TypeScript API wants for it what a change wants.
10. A read does not wait for projections, also when the request names a change. None of them writes these rows.

## Before an environment names it

Unpair the real extension once on staging while this host answers there. The grant must be ended, not refused with
403: only that shows what the browser says of where the extension's request comes from.

## Database access

The host reads `DATABASE_URL_CATALOG`, besides what every context needs.

1. Its login needs `SELECT, INSERT, UPDATE` on `catalog_operator_session_grants`.
2. The login of Identity needs `SELECT` on `event_store_events`.

## Proof

`deployables/platform-api/__tests__/native-operator-session-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares the
status, headers and body of each answer, then every row. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof).