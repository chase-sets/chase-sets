# Operator session API

The routes that make, show and end the grant an operator pairs the browser extension with, the one that tells the
extension what to look at next, and the one that takes the names of sets it saw, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript routes stay, and answer
until `PLATFORM_API_NATIVE_CONTEXTS` names `operator-session`, as staging and previews do. Both write the same rows under
the same lock, so requests may be split between them.

| Route | Who | What |
| --- | --- | --- |
| `GET /api/catalog/operator-session` | a platform administrator with `catalog.view` | the grant there is, or the last one there was, without the grant itself |
| `POST /api/catalog/operator-session/grant` | a platform administrator with `catalog.manage` | a new grant in place of the last one |
| `DELETE /api/catalog/operator-session` | a platform administrator with `catalog.manage` | ends the grant there is |
| `DELETE /api/public/catalog/operator-session/grant` | whoever brings the grant as a bearer token | ends that grant |
| `GET /api/public/catalog/operator-session/observation-requests/current` | whoever brings the grant as a bearer token | what the extension is to look at next |
| `POST /api/public/catalog/operator-session/scope-observations/tcgplayer-set-names` | whoever brings the grant as a bearer token | keeps the sets of a product line that the extension saw |

The host relays everything else under `/api/public/catalog/operator-session`: what the extension sends of prices and
of sealed products.

None of these routes, native or not, asks another server for anything. What the extension reads of a provider's
pages it reads in the operator's own browser.

## What it refuses and what it keeps

This section is about making, showing and ending a grant. What the extension is told and what it sends is in the
sections after it.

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

## What the extension is to look at next

1. A grant that nobody has or that was ended is refused before the lock is asked for, here and for what the
   extension sends. The grant counts while its maker operates the platform: the membership, its account and its user are active by
   their events in Identity. Otherwise it is ended and the answer is 403 `authority-lost`. Where the events cannot
   be read it is 503 `authority-unavailable`, and the grant stays. Each question renews the grant for 30 days, also
   one that is refused for what follows.
2. Only `version=2` is answered with a request. Without a version, or with `1`, the answer is 503
   `request-source-unavailable`, and with anything else 400 `invalid-route`.
3. The address the request was sent to says for which environment it asks: that of the operators' pages on staging
   or in production. At any other it is 403 `environment-refused`, so the host has to believe the proxy in front
   of it (`CHASE_SETS_TRUST_FORWARDED_HEADERS`).
4. One request is open at a time. The question closes the open one if it has expired and opens the next, unless
   `CATALOG_INTEGRATION_WORKER_MODE` is `disabled`. The worker does the same; an advisory lock keeps the two apart.
5. Before a request is given it is compared with what the Catalog wants now: its scope, the accepted mapping and
   the version of the provider's profile. One that is not wanted any more is closed with
   `extension-request-stale`, and the answer is `null` until the next question. A request of which half an answer
   came is closed too.
6. A request is given to one grant and one environment for five minutes, and twice at most. Its id is another one
   each time. All of this is one transaction; where it fails the answer is 503 `observation-store-unavailable` and
   nothing was given.
7. Each request that was closed without an answer is logged as `catalog.extension-child.failed` once that is stored.

The rules are those of the [worker's runner](../../../scope-sync-batches/api/batch-runner/README.md), which this
crate calls. Where the host cannot read a setting of theirs, or `CATALOG_PROVIDER_SEND_WINDOW_ENABLED` says that a
provider send window may be armed, it relays the question, and whatever sets the extension sends, before anything is
stored.

## The names of sets

1. The grant counts as it does for the question above, before the body is read.
2. A list may be an answer to a request, which `X-Catalog-Observation-Request-V2` names by the id it was given with.
   An id that is none is 400 `invalid-observation-request`, and an answer at no address of operators 403
   `environment-refused`.
3. A body is at most 2 MiB (413 `body-too-large`) and ends within five seconds (408 `request-timeout`). Where the
   host has no room for it now, the answer is 503 with `Retry-After`.
4. It is a list of up to 5,000 sets of one product line with exactly the members of the contract, or is 400
   `invalid-body`. Texts are kept as TCGplayer has them, control characters too. A line that nobody imports is 422
   `product-line-unsupported`. An answer may say instead why there is no list: one of three fixed codes.
5. Only sets that TCGplayer shows as active are kept, each for the single cards of the line and, for three games, for
   their sealed products too. A set that is missing stays as it was. Each new or changed one is matched with the
   Catalog's scopes, and what fits is proposed for review. The rules are those of the
   [worker's refresh](../../../provider-scope-discovery/api/provider-scope-refresh-runner/README.md).
6. An answer is kept, its request closed and its job ended in one transaction, so nothing of it is there when
   something fails: 503 `custody-unavailable`, or `scope-observations-unavailable` where what is stored does not fit
   together. The extension may send it again.
7. The same text sent again for the same request is told the same counts and changes nothing. Any other answer to a
   request that is closed, was given to another grant or environment or has run out is 409
   `observation-request-closed`, and one about another line 409 `observation-line-mismatch`. A request that the Catalog
   no longer wants is closed by its answer, which is 409 too, also where that cannot be stored: then the next question
   closes it.
8. Where sets that nobody asked for cannot be kept, the answer is 503 `scope-observations-unavailable` and the
   provider's refresh schedule says that the run failed.
9. One request at a time keeps what the extension saw, in all processes: lock `84518451`. It does not wait for those
   that ask for or end a grant.

## Before an environment names it

Unpair the real extension once on staging while this host answers there. The grant must be ended, not refused with
403: only that shows what the browser says of where the extension's request comes from.

Give the host the settings that stop imports as the TypeScript API and the worker have them:
`CATALOG_INTEGRATION_WORKER_MODE`, `CATALOG_PROVIDER_SEND_WINDOW_ENABLED` and those of
`promotion::rollout::IMPORT_SETTINGS`. Without them it would ask for what the others have stopped.

## Database access

The host reads `DATABASE_URL_CATALOG`, besides what every context needs.

1. Its login needs `SELECT, INSERT, UPDATE` on `catalog_operator_session_grants`.
2. To tell the extension what to look at:
   - `SELECT, UPDATE` on `catalog_set_name_requests`, `catalog_sealed_request_parts`,
     `catalog_source_observation_integration_durable_jobs` and `catalog_scope_sync_state`
   - `SELECT, INSERT` on `catalog_source_observation_integration_job_events`
   - `SELECT, UPDATE` on `catalog_scope_records`, `catalog_provider_scope_mappings`,
     `catalog_provider_scope_observations`, `catalog_provider_integration_profile_versions` and
     `event_store_streams`, whose rows are locked and not changed
   - `SELECT` on `event_store_events`
3. To keep the names of sets, besides that:
   - `INSERT` on `catalog_provider_scope_observations`, `event_store_streams` and `event_store_events`, and `USAGE` on
     the sequence of its positions
   - `SELECT, INSERT, UPDATE` on `catalog_provider_refresh_schedule` and `catalog_scope_record_proposals`
   - `SELECT` on `catalog_reference_record_aliases`
4. The login of Identity needs `SELECT` on `event_store_events`.

## Proof

`deployables/platform-api/__tests__/native-operator-session-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares the
status, headers and body of each answer, then every row. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof).