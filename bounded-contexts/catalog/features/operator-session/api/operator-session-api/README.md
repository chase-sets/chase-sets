# Operator session API

The routes that make, show and end the grant an operator pairs the browser extension with, the one that tells the
extension what to look at next, and those that take the names of sets and the products of a set it saw, for the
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
| `POST /api/public/catalog/operator-session/catalog-observations/tcgplayer-sealed-products` | whoever brings the grant as a bearer token | keeps the products of a set that the extension saw, in parts |

The host relays one thing: the end of an answer with sealed products (see [below](#the-products-of-a-set)).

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
crate calls. Where the host cannot read a setting of theirs, it relays the question, and whatever sets and products
the extension sends, before anything is stored.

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

## The products of a set

1. They answer a request for one set, of sealed products or, for three games, of cards. `X-Catalog-Observation-Request-V2`
   names the request, always. The grant counts and the address is looked at as for the names of sets.
2. An answer comes in parts, in any order, and then an end that names them all. `X-Catalog-Sealed-Part-Index` says which
   part it is, from 0 to 499; without it, it is the end. A part is at most 2 MiB and has up to 24 sealed products or 500
   cards; an end is at most 36,000 bytes. What does not have exactly the members of the contract is 400 `invalid-body`.
   Numbers and texts are kept as they came, texts without characters that are not shown.
3. A part is of the set its request asks for, or is 409 `observation-set-mismatch`. The same part again is told the same,
   also after the end. Another one in its place is 409 `observation-part-conflict`, and one with a product of another
   part 409 `observation-product-duplicate`. All parts together have at most 12,000 products and 16 MiB, or the next one
   is 413 `observation-answer-too-large`.
4. The end has the SHA-256 of each part in their order, and how many products there are. Where the parts are others, or
   were not all seen at the same time, it is 409 `observation-manifest-mismatch`, and the request stays open. An end may
   say instead that the set is empty, or why there is nothing, both only without a part. The reason is one of four fixed
   codes, and where a page was another than expected, its place is one of a fixed list. Both are in the job's result and
   in the log.
5. A card becomes the product id of the one Item that is its exact printing: an Item that was promoted from the same
   set, by the card's number and, in its name or rarity, the art. It is a reference on the Item and nothing else. A card
   that fits none, or more than one, or whose Item has another product, is named in the answer and in the job's result,
   with why. So is one whose Item was archived or given another product since, and one whose product is on another Item.
   Who has a product is asked of the Items' events as well, because the read model may be behind them and shows a
   product only on the Item that got it last.
   Each finish of a Pokemon card is an Item of its own, and several can share one product: the first has `product:1`,
   and another one `product:1:foil`, `product:1:1st-edition` or `product:1:reverse-holofoil`. They are known by the
   card's number and its name without the marks that only describe it. A finish that waits for its Item keeps its
   place, and where one is sold by itself the others get nothing.
6. Whether a request is for sealed products is looked up before anything else is done with its end. Their end is the
   TypeScript API's: it makes observations and candidates of them. It finds the parts wherever they were kept, because
   both keep them in the same rows.
7. All that an end does is one transaction, with the limits and the lock of the names of sets. Where it fails the answer
   is 503 `custody-unavailable`, or `source-observations-unavailable` where what is stored does not fit together or the
   links were not written, and the extension may send it again. The parts' products are dropped once the request is
   closed; their digests stay.
8. Which characters are not shown, and which are letters in a card's name, is as the Unicode tables this host is built
   with say. Node has its own, so of a character that is new in one of them the two may think differently.

## Before an environment names it

Unpair the real extension once on staging while this host answers there. The grant must be ended, not refused with
403: only that shows what the browser says of where the extension's request comes from.

Give the host the settings that stop imports as the TypeScript API and the worker have them:
`CATALOG_INTEGRATION_WORKER_MODE` and those of `promotion::rollout::IMPORT_SETTINGS`. Without them it would ask for
what the others have stopped.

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
4. To keep the products of a set, besides that:
   - `INSERT` on `catalog_sealed_request_parts`
   - `SELECT` on `catalog_merge_candidates`, `catalog_items` and `catalog_external_catalog_item_references`
5. The login of Identity needs `SELECT` on `event_store_events`.

## Proof

`deployables/platform-api/__tests__/native-operator-session-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares the
status, headers and body of each answer, then every row. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof).