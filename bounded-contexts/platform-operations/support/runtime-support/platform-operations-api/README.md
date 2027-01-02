# Platform Operations API

Thirty reads, for the staff who work through what waits for them and set the limits of the site, and
for the buyer and the seller of a support request. Forty-two changes: what people say of the site, what staff
make of it, what they do about something that was reported and about an account that stands out, the help pages they looked at again, the limits
themselves, and what becomes of a support request, down to its decision and the remedy that pays it. They are for the
[native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes
stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `platform-operations`. Both read the same
tables and write the same events, so requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT` hands
single routes back, such as `POST /api/experience/platform-feedback/{id}/archive`.

| Route | Needs | Handler |
| --- | --- | --- |
| `GET /api/experience/reported-content`, `/metrics` and `/{targetType}/{targetId}` | `reported-content.view` | `reported.rs` |
| `POST /api/experience/reported-content/{targetType}/{targetId}/actions` and `/acknowledge` | `reported-content.view` | `moderation.rs` |
| `GET /api/experience/risk-alerts`, `/metrics` and `/{alertId}` | `reported-content.view` | `alerts.rs` |
| `POST /api/experience/risk-alerts/{alertId}/actions` | `reported-content.view`, and `payout-review-holds.manage` to ask for a review | `alerts.rs` |
| `GET /api/experience/platform-feedback`, `/metrics` and `/{id}` | `platform-feedback.view` | `feedback.rs` |
| `GET /api/experience/platform-feedback/export` | `platform-feedback.export` | `feedback.rs` |
| `GET /api/experience/platform-feedback/prompt` | a caller | `feedback.rs` |
| `POST /api/experience/platform-feedback` and `/dismiss` | a caller | `saying.rs` |
| `POST /api/experience/platform-feedback/{id}/review`, `/{id}/archive` and `/{id}/notes` | `platform-feedback.manage` | `saying.rs` |
| `POST /api/experience/platform-feedback/bulk/review` and `/bulk/archive` | `platform-feedback.manage` | `saying.rs` |
| `GET /api/platform/commercial-terms-attention` | `platform-policy.view` | `attention.rs` |
| `GET /api/platform/public-doc-reviews` | `platform-policy.view` | `doc_reviews.rs` |
| `POST /api/platform/public-doc-reviews/{locale}/{articleSlug}/{policyKey}/confirm` | `platform-policy.manage` | `doc_reviews.rs` |
| `GET /api/platform/insights/ops/reconciliation-runs` | `insights-dashboards.view` | `comparisons.rs` |
| `GET /api/platform/rate-limit-policy` and `/{id}` | `security.platform.manage` | `policies.rs` |
| `POST /api/platform/rate-limit-policy` and `PUT /{id}` | `security.platform.manage` | `policies.rs` |
| `GET /api/platform/support-deadline-policy` and `/{id}` | `support.platform.view` | `policies.rs` |
| `POST /api/platform/support-deadline-policy` and `PUT /{id}` | `support.platform.manage` | `policies.rs` |
| `GET /api/marketplace/support-requests/ops` | `support.platform.view` | `queue.rs` |
| `GET /api/marketplace/support-requests/ops/{id}` | `support.platform.view` | `whole.rs` |
| `GET /api/marketplace/support-requests/ops/{id}/return-decision` | `support.platform.view` | `returned.rs` |
| `GET /api/marketplace/support-requests/purchases`, `/sales` and `/{id}` | `support.view` | `parties.rs` |
| `GET /api/marketplace/support-requests/{id}/return-decision` | `support.view` | `returned.rs` |
| `GET /api/marketplace/support-requests/orders/{orderId}` | `support.view` | `orders.rs` |
| `GET /api/marketplace/support-requests/participant-attempts/{attemptId}`, and the same below `/{id}` | `support.view` | `participants/found.rs` |
| `GET /api/marketplace/support-requests/flows` | `support.view` | `parties.rs` |
| `POST /api/marketplace/support-requests/{id}/escalate`, `/cancel`, `/close`, `/return-condition-dispute` and `/offers/{offerId}/decline` | `support.manage` | `participants.rs` |
| `POST /api/marketplace/support-requests/{id}/responses` and `/offers/{offerId}/accept` | `support.manage` | `participants.rs` |
| `POST /api/marketplace/support-requests`, where it names no photos | `support.manage` | `participants/opening.rs` |
| `POST /api/marketplace/support-requests/{id}/evidence`, where it names no files | `support.manage` | `participants.rs` |
| `GET /api/marketplace/support-requests/{id}/attachments/{attachmentId}` | `support.view`, asked by the handler | `attachments.rs` |
| `POST /api/marketplace/support-requests/{id}/attachments` | `support.manage`, asked by the handler | `attachments.rs` |
| `POST /api/marketplace/support-requests/participant-attempts/{attemptId}/attachments` | `support.manage` | `participants/intake.rs` |
| `POST /api/marketplace/support-requests/{id}/resolve`, which refuses every party | `support.manage` | `operators.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/escalate`, `/cancel`, `/close` and `/return-delivery` | `support.platform.manage` | `operators.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/evidence`, where it names no files | `support.platform.manage` | `operators.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/responses` and `/resolve` | `support.platform.manage` | `operators.rs` |
| `POST /api/marketplace/support-requests/ops/escalate-overdue` | `support.platform.manage` | `operators.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/return-refund/release` | `support.platform.manage` | `remedies.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/remedy-proposals` and `/preview` | `support.remedies.propose` | `remedies.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/remedy-proposals/approve` | `support.remedies.approve` or `.approve-elevated` | `remedies.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/remedy-corrections` | `support.remedies.correct` | `remedies.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects` | `support.remedies.override-return` | `remedies.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects/{effect}/retry` | `support.remedies.retry` | `remedies.rs` |
| `POST /api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects/{effect}/override` | `support.remedies.waive` | `remedies.rs` |

`/prompt` tells a caller of their own account, `POST /platform-feedback` and `/dismiss` speak for it, and `/purchases`, `/sales` and `/{id}` of the support
requests their account bought or sold, as does what is below `/{id}`. `/orders/{orderId}` tells of an order it bought or sold, and `/participant-attempts` of its own attempts. `/flows` tells everyone the same. The others tell staff of every
account.

[`native-rate-limit-window`](../../../features/rate-limit-policy/read-model/native-rate-limit-window) and
[`native-deadline-window`](../../../features/support-requests/read-model/native-deadline-window) read the
stored text of the two policies and hold what each was at launch.
[`native-policy-documents`](../../../../../infrastructure/platform-policy/native-policy-documents) reads the
documents, and stores one that is made or changed. The responsibility a decision names is
checked by the same code that
[projects support requests](../../../features/support-requests/read-model/support-request-page-runner),
which also tells from its events what a request is by now, and what a refund of its order can be at most.
`steps.rs` holds the rules of each step, and `decisions.rs` those of the ones that name an amount or say who
is responsible. Those of evidence are in `evidence.rs`. Those of a remedy are in `remedy_rules.rs`, what it is made of in `remedy_terms.rs`, its limits
in `remedy_policy.rs`, and which of its steps support is offered in `remedy_offers.rs`.
Which action fits what was reported, and what an id looks like, comes from
[`native-reported-content`](../../../../../infrastructure/event-core-postgres/native-reported-content),
with which every consumer reads those events. `actions.rs` stores what staff do about something in a queue, and
[`native-payout-review-hold`](../../../../settlement/features/wallets/api/native-payout-review-hold) holds an
account's payouts and knows which accounts are the operator's own. `flows.rs` holds the kinds of case as text. A test compares it with `flow-catalog.ts`.

## The policy console

`policy_console.rs` answers `GET /api/platform/policy-console`, `/{policyKey}` and
`/{policyKey}/documents/{documentId}`, for `platform-policy.view`, and `POST /{policyKey}/revisions`, for
`platform-policy.manage`. They read the policies of eleven contexts, so the host has a name of its own for them,
`policy-console`, and answers them only where that is named, as in staging and
previews.

1. Which policies there are, what each is for and what holds of it while nobody has set it is in `src/policies.json`.
   `deployables/platform-api/__tests__/native-policy-console.test.ts` writes that file from the policies themselves,
   and fails when it is not theirs any more.
2. A value is told as it is stored, also one its policy could not read. A stored policy that is not in the list is
   left out, and one that lies with another context than its own is told by the list, as in the TypeScript API.
3. All three wait for what Platform Operations projects, not for what the other contexts do.
4. Its login needs `SELECT` on `platform_policy_documents` and `platform_policy_document_history` in the databases of
   Platform Operations, Payments, Identity, Settlement, Commercial Terms, Marketplace, Pricing, Public Presence,
   Discovery, Ordering and Channels, and what a wait for Platform Operations reads. To set a policy it also needs, in the
   databases of Platform Operations, Payments, Identity, Settlement, Commercial Terms, Marketplace, Public Presence,
   Discovery, Pricing, Ordering and Channels, `SELECT` and `INSERT` on `event_store_events`, `SELECT`, `INSERT` and
   `UPDATE` on `event_store_streams`, and `USAGE` on `event_store_events_global_position_seq`.

Setting a policy:

1. This host sets the policies whose values it can judge: those that the crates of eleven contexts export as
   `POLICIES`. Each judges a value by its context's own rules, those of Platform Operations in `policies.rs`,
   `remedy_policy.rs` and `policy_values.rs`. `policy_console.rs` of the host lists the eleven. The TypeScript API
   sets every other policy, and is sent the request before its body is read.
2. What is from now on changes the document in force, or makes one. What is from later on is a new document, and the
   one in force ends where it begins, in one append. While the value in force cannot be read, nothing can be set for
   later.
3. Setting a policy stores nothing before its one append, so a request that finds no room here, or one this host
   cannot judge, is left to the TypeScript API.
4. A request has no key. The same body sent again is another change, or is refused where it meets the document that
   the first one made. Of two at once one is refused, as for a policy set by its own route.
5. A body that is no JSON, is `null`, or holds the character NUL is left to the TypeScript API.

What differs from the TypeScript API:

1. A database that fails is a 500 here and is logged. There it is a 400.
2. This host reads which document is in force each time. The TypeScript API may go by what it read up to a second ago.

## What agents read

At `/mcp`, `agents.rs` answers these tools and one address with what the read of a route finds. The
[host](../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call them, and answers one only
while each route it tells of is native.

| Tool or address                                                                    | Route under `/api/marketplace/support-requests` |
| ---------------------------------------------------------------------------------- | ----------------------------------------------- |
| `platform-operations.list-support-requests`                                        | `/purchases`, or `/sales` for `side` `seller`   |
| `platform-operations.get-support-request`                                          | `/{id}`                                         |
| `chase-sets://platform-operations/{accountId}/support-requests/{supportRequestId}` | the same                                        |

A request is told without the kind of case it is and without what may be done about it, which its route adds, and with
a short `status` beside it.

## What the host relays

1. Below `/api/marketplace/support-requests`: who looked at the photos of a case, `/ops/{id}/attachments/access-audit`.
2. `POST /api/platform/policy-console/{policyKey}/revisions` for a policy this host cannot judge, and all of the
   console where `policy-console` is not named. The host also relays
   `/support-reference-lookup/{reference}`, `/operations-attention`, `/insights/ops/summary`, `/insights/ops/series`
   and `/insights/offer-economics/summary` unless `platform-control` is on, which answers them
   (`features/projection-operations/api/platform-control-api`), and `/provider-connections` unless `catalog-providers`
   is on beside it.
3. Evidence that names files or an upload, by its body and whoever sends it, and a request that is opened with photos.
4. The three routes of photos where this host has no bucket, and the two that take some where it has no program to
   draw them with (`photos_left`), or too little room. [Photos of a case](#photos-of-a-case) says more.

A test fails when the context has a `GET` that is neither served nor in this list, and when the feedback has a route
or a permission this host does not know.

## Database access

The host reads `DATABASE_URL_PLATFORM_OPERATIONS`, which every context needs for the rate limits. For
these routes its login also needs `SELECT` on:

1. `platform_operations_reported_content_queue_pages`, `platform_operations_risk_alert_queue_pages`,
   `experience_platform_feedback_pages`, `experience_platform_feedback_prompt_pages`,
   `platform_operations_commercial_terms_attention_pages`,
   `platform_operations_public_doc_review_queue_pages` and
   `platform_operations_gmv_reconciliation_runs`.
2. `platform_policy_documents` and `platform_policy_document_history`.
3. `support_request_pages`, `support_return_label_sources`, `support_shipment_sources`,
   `support_order_sources`, `support_payment_dispute_sources` and
   `support_order_affected_line_amounts`, and for a refund `support_order_refund_sources`,
   `support_order_refund_payments`,
   `event_projection_group_generations` and `event_subscription_applications`.
4. `event_store_events`, for the actions that answer a report and for what was done with a feedback, a
   report, a help page or a support request.
5. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

For the changes it also needs:

1. `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`.
2. `USAGE` on the sequence `event_store_events_global_position_seq`.

To ask for a review of payouts it needs the same three on Settlement's database, and `SELECT` on its
`event_store_events`. On Identity's it needs `SELECT` on `identity_user_memberships`, `event_store_events`,
`event_projection_group_generations`, `event_projection_blocked_streams`, `event_projection_recovery_markers`,
`event_subscription_checkpoints` and `event_subscription_applications`. For the photos of a case it needs `SELECT` on
`auth_identity_account_capabilities` of Auth's, which tells whose staff may look at every case. That is read only where
this host has a bucket.

## Photos of a case

They are in the bucket the TypeScript API is given for the photos of a listing, as private objects. This host uses it
when `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` is `s3` and `MARKETPLACE_LISTING_PHOTO_S3_BUCKET`, `_REGION`,
`_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` are all set. A photo is drawn anew by a program of its own, which
`NATIVE_LISTING_PICTURE_MAKER` and `NATIVE_LISTING_PICTURE_LIBRARY` name. What that does, which sample it has to draw
first as the TypeScript does, and how much memory it may take is in the
[README of evidence pictures](../../../features/support-requests/api/native-evidence-pictures/README.md). Staging
gives this host the bucket and not the program, so there it shows photos and takes none. The other environments give
it neither.

Three kinds of streams are written besides those of the cases:

1. `support.evidence-access-{id}`: who asked for a photo of the case or to add some, and what was decided.
2. `support.attachment-operation-{id}-{upload}`: each step of an upload. The
   [cleanup locator](../../../features/support-requests/read-model/cleanup-locator-runner) reads the same events, and
   its crate decides which comes next.
3. `support.participant-intake-{id}-{upload}`: what an upload for a case that is not opened yet was for.

As in the TypeScript, these events name no trace, and no answer about photos names them in its commit headers.

## What it refuses and what it keeps

1. A page of reports, alerts, feedback or support requests has 1 to 250 rows, 50 unless asked. One of
   reconciliation runs has 1 to 100, 24 unless asked, and takes no offset. A limit out of range is held
   within it, and an offset below 0 is 0. One that is no whole number is 400 `invalid_query`, where the
   TypeScript answers 500.
   The file of feedback has all that the filters let through. Of more than 50,000 it has the newest, and
   its name and last line say so. It is read 500 rows at a time, where the TypeScript reads all at once: what
   is said after its first line is not in it, and one that is reviewed or archived meanwhile is told as it is
   by then, or is missing from a file of one status. The name is sent first, so when the 50,001st comes after
   they were counted, only the last line says that the file is cut, and when one of them goes, only the name.
2. A filter that is empty or `all` lets everything through. One nobody knows lets nothing through, except
   in the queue of support requests, where it is as if it were absent.
3. What was reported is told once a report of it is there. A row without its policy counts as critical and
   late. `attentionOnly=true` is what is open, and critical, high or late, with no action since it was
   reported. Any other value of it is as if it were absent.
4. The detail of a report tells how many reporters there are, and never who.
5. An account is not asked again about one thing it has spoken of. Without a thing it is asked again after
   30 days. It is not asked while it has put the question off.
6. A read that names the writes it must see waits for them: those below `/platform-feedback` for
   `experience-platform-feedback-projection`, one report for `reported-content-queue-projection`, one
   alert and the totals of the alerts for `risk-alert-queue-projection`, those of support requests for
   `support-request-projection`, and all others for every projection of the context. The permission is
   checked first, where the TypeScript waits first. A read of support requests whose
   `Chase-Sets-Read-Target-Context` names another context waits for that one's in the TypeScript, and
   here for the same projection as without it. `/ops/{id}`, `/orders/{orderId}`, `/return-decision` and
   `/participant-attempts` read this context alone and wait for every projection of it. Where no context
   is named, the TypeScript has them wait for those of the other contexts of `/api/marketplace` too.
7. A failure of the database is 500 on every route. On `/prompt` the TypeScript answers 400.
8. A reconciliation run whose times are infinite is 500, as in the TypeScript. One before the year 100 is
   500 too, where the TypeScript tells it. Nothing writes either.
9. A policy without a document in force is told as it was at launch, with `fallback` for its source. Of
   two documents in force the one that begins last is told, then the one revised last.
10. A policy is read again for every request. The TypeScript API keeps one for up to a second, and after a
    failed read tells the last one it kept, where this host answers 500. The end of a policy in force comes
    from the same statement as its value, where the TypeScript reads it afterwards.
11. A document in force that holds no such policy is 400 `validation_failed`, as in the TypeScript, and one
    with a value nobody can take for a number is 500. `/{id}` tells a document as it is stored, whatever
    that is, and only one of its own policy.
12. A document's revisions begin with the last one recorded. Those of one moment follow the number of
    their id, the greatest first.
13. A document with a time that is infinite or before the year 100 is 500. The TypeScript tells the first
    as none. Nothing writes either.
14. The queue shows what needs support now, unless a status or a search is asked for: open requests that
    are urgent, late or ready for support, returned items whose condition is disputed, and remedies that
    need an action. First come those the parties do not agree on, then the one due first.
15. A buyer and a seller read a request without what support keeps to itself: its notes, why it took the
    case, the account that answered, what a finding rests on, and why a label failed. A seller does not get
    the buyer's label, and a buyer reads what a label cost only where the buyer pays for it. A request of
    others is 404, as is one nobody opened.
16. A decision without a finding is told with the undetermined one. An approval whose reserve ran out is
    told as expired from that moment, before anything writes it.
17. A decision whose finding breaks the rules of its case, and in `/{id}` a kind of case nobody knows, are
    500, where the TypeScript answers 400. In `/ops`, `/purchases` and `/sales` a request of such a kind
    that has a decision is told, or is 500 if the decision holds a complete finding. The TypeScript refuses
    the whole page for it.
18. A time that has to be compared and is infinite, or before the year 1000, is 500. So is `/ops` where the
    only deadline of a request is infinite. The TypeScript tells the request, except where the arrival of
    its order is infinite. Nothing writes either.
19. `/flows`, `/{id}` and `/ops/{id}` tell the hours in force, by rules 9 to 11.
20. `/ops/{id}` tells what support can do: the most it can refund, the amount last offered where that is not
    more, the findings of the kind of case, and the steps of a remedy with the key each expects and whether
    this caller may take it. While what was paid is not known no amount is told. A kind of case nobody knows
    is 500, where the TypeScript answers 400.
21. What the seller objected to a return, and what support decided, is read from the events of the case, and no
    cache keeps it. A party is not told who decided. Support is told what a full refund would pay by now: the
    amount decided or what is left of the order, whichever is less, without the label the buyer pays for. It is
    none while an amount can be missing.
22. `/orders/{orderId}` tells who may open a request which side of the order they are, the lines whose amount is
    known, and the request that is open already. Every refusal is 404 with its reason. A failure of the
    database is 500, where the TypeScript answers 404.
23. What became of an attempt is `committed` once the page of the case shows it, `confirming` until then, and
    `not-recorded` where no event has it, also for a case of others. It is `unknown` where the events cannot be
    read, which is 200 like the others, as in the TypeScript.
24. A help page waits for a look since a policy it cites was revised. Its age is in whole days, 0 for a time
    to come and `null` for one that is infinite. One before the year 100 is 500, where the TypeScript tells
    an age. Nothing writes either.
25. Who may not use the routes of the help pages is refused with a code in the body, as everywhere else on
    this host. The TypeScript answers the same status without a body.

Of a change:

1. Who says something is known from the session. A body that names a user, an account, a member or an
   invitation is 403, before anything else in it is looked at.
2. Feedback has a whole rating from 1 to 5, one of seven topics, one of seven workflows and the path it was
   given on. A comment has at most 1,000 UTF-16 units and a note 2,000. A comment that is no text is none.
3. An account speaks of one thing once: what it says of it has the same id on every host, so its events are
   there once too. Of a workflow without a thing it speaks once in 30 days, which is judged by the pages.
4. A question that is put off is not asked for a week from the last time.
5. What staff do needs the page of the feedback, and what the feedback is by now is read from its events.
   What was reviewed or put away already is answered as before and stored once. What was put away is not
   reviewed any more. A note is stored each time it is sent.
6. Many are looked for before the first of them is reviewed or put away. Where one is not there the answer is
   400, and nothing was changed. One that was put away in the meantime is skipped.
7. A change waits for no projection. When another writer was first the answer is 409
   `conflict` with the text of the event store, and nothing was stored.
8. A body on `/platform-feedback` or `/dismiss` that is no JSON is 400, where the TypeScript answers 500.
   What staff send may be no JSON, and then says nothing. A value without a text is 400 too, as are a null
   character, half of a surrogate pair and a note that is `null`, where the TypeScript answers 500.
9. A failure of the database, and a stored event nobody writes, are 500. For such an event of a feedback the
   TypeScript answers 400.
10. An action names a listing, a review or an account's profile that the queue has a report of, and is one
    of those its kind allows. To withdraw a review or a reply, or to blank a review's text or a profile's
    name, needs a note. A body says `action` and `note` and nothing else. Every refusal has a `reason` of
    its own, and is 400 `validation_failed`.
11. An action is stored once for the `Idempotency-Key` its page gave it. Sent again, to either host, it is
    answered as the first time. The same key for another action, note or member of staff is refused.
12. `If-Match` tells when the latest action that the page showed was recorded, or `"none"`. When a later one
    is there the answer is 409 `action_outdated`, and nothing is stored. A request without a key and
    without `If-Match` is stored each time it is sent.
13. To unlist a listing stores a second event in the same append, which tells the marketplace to do it.
14. A look at a report is stored once for each time it was reported anew, and is answered as the first one
    after that. What was acted on since it was reported cannot be looked at any more. This is read from
    the events, so it holds before the page has them.
15. When another writer was first, an action and a look are judged again by what is there now, up to eight
    times. After that the answer is 500, and nothing was stored.
16. A time in `If-Match` that only JavaScript reads, such as one that ends with `GMT+2`, is refused, where
    the TypeScript takes it. Half of a surrogate pair in a note is 400, where the TypeScript answers 500.
17. A policy is set by a document with an id of its own, or a document is changed whole: what the body leaves
    out is not kept from before. It holds from now where the body does not say from when, and is in force
    unless `status` is `inactive`. No two in force may be of one policy at one time, which the table is asked.
    One is put in force, or changed while it is, only while every other document of its policy is still as the
    table shows it.
18. The value is checked before it is stored, and stored as it was asked for: the limits with their numbers
    made numbers, the deadlines with everything `flows` holds. A limit that is no number is refused
    before anything else of the policy is looked at.
19. A document is changed by the route of its own policy. Any other id is refused like one that does not
    exist. There is no key to send with a change, so one that is sent twice is stored twice.
20. Every refusal of these is 400 `validation_failed` with its reason. A body that is no JSON is 500, as in the
    TypeScript, and so is one with half of a surrogate pair or with a number no double holds. A time is a day,
    or a day with a time and a zone; of the odd ones the TypeScript refuses some in other words. A connection
    or a commit that was lost is 500, where the TypeScript answers 400.
21. A buyer or a seller sends each step on a support request as an attempt: `Idempotency-Key` names it, 22 to
    128 letters, digits, `_` or `-`, and `X-Support-Request-Hash` is the SHA-256 of what it asks for. Its event
    and a receipt of it are stored in one append. Sent again, to either host, it is answered from the
    receipt, also after the request ended. The same name for another step is 409
    `participant-attempt-conflict`.
22. Before a step of theirs all events of the request are read, and every receipt is compared with the events
    before it. Where they do not agree the answer is 503 `history-invalid`, and nothing is stored. A request
    of others is 403. Only the account that opened a request cancels it, and only its seller disputes what
    came back.
23. When another writer was first, the step is not judged again: it is 409 `participant-concurrency-unknown`,
    unless the other writer stored the same attempt. A step that was done already by another attempt is 409
    `participant-command-not-recorded`. Any other failure is 503 `participant-authority-unavailable`, or
    `authority-unavailable` where the events could not be read.
24. A body of theirs that is no JSON, or that names half of a surrogate pair, is 400 in words of this host.
    The TypeScript tells the first in the words of its parser, and answers 503 to the second.
25. What support does with one request needs its page, and is judged by its events. What was done already is
    answered with the version it has. When another writer was first the answer is 400 with the text of the
    event store. There is no key: a step that was sent twice finds that it was done, or is refused by the
    rules.
26. A return is delivered at `deliveredAt`, or now where the body has no text there. The refund is due 120 hours
    later. The `reason` of the other steps is made a text as JavaScript makes one.
27. `escalate-overdue` looks at the first 100 late requests without an end, or at `limit` of them, 1 to 250, and
    takes to support what is not there yet. One that ended or was changed after its page was read counts as
    skipped, and the rest go on. A `limit` that is no whole number is 500, as in the TypeScript.
28. A body of support's that is no JSON is 500 for `/escalate`, `/cancel`, `/responses` and `/resolve`, which holds
    for a party's `/resolve` too, and says nothing for the others.
    With half of a surrogate pair it is 500 for `/return-delivery` too, where the TypeScript answers 400. A
    text with a null character is 400 in words of this host. A stored event nobody writes, and a connection or
    a commit that was lost, are 500 where the TypeScript answers 400.
29. An answer names one of nine types, and its flow has to allow it. Only the seller and support answer. A
    return, a part of the money or a replacement is an offer, which waits for the buyer, and no other answer is
    taken until the buyer has decided. The seller disputes a request once. A confirmed cancellation decides the
    request in the same append, and so does an offer that is accepted. Payments and Ordering refund or cancel by
    the events of a decision, and this host asks neither.
30. A refund is at most what is left of what the buyer paid for the order. One of some lines, and one of a
    return because the buyer changed their mind, is at most those lines and their sales tax. Where the order's
    own events are too old to say what was paid, it is at most the sum of the lines, or the total of the order.
    A full refund and a return give back all of that, and a partial one names its amount.
31. While the rows with what was paid can miss an amount, nothing is decided that refunds something:
    `order-refund-unknown` is 503 to a party that answers, and 409 to staff and on `/{id}/resolve`. What was sent
    can be sent again.
32. A return for a refund needs everything the buyer has to show, and from 250.00 on support has to agree to it.
33. Support decides with a finding: who is responsible, by a reason that belongs to the flow, and what that
    rests on. A request has one decision. The same one sent again is refused, because it would be of another
    moment, and so is every decision of a party, with the first reason the rules have.
34. A remedy pays a decision with an amount otherwise than the usual refund does: the platform can bear a part of
    it, and the refund can wait for something. Each step stores its events in one append to the request, and
    calls nobody. Settlement keeps the platform's part when it reads that this was asked for, and Payments
    refunds when it reads that the refund was released. Payments makes one refund for a case. That of a full or
    partial refund goes with the decision, and that of a return with its release, so no remedy is proposed or
    approved after either.
35. The policy in force says which reasons and triggers there are, how much each permission allows, and when a
    second approval or a stronger one is needed. A proposal names who pays, the seller, the platform or both, and
    is refused where its amounts say otherwise. It is held to the limit of the strongest permission of whoever
    makes it, and an approval to the one it is given by. Such a policy that cannot be read is 400, and nothing is
    proposed or approved meanwhile.
36. A request has one proposal. Its approvals come from different people, whichever accounts they use, and where
    two are needed neither is the one who proposed it. What was recorded without a person is told apart by its
    account. What the platform bears has to be reserved first, and an approval that comes after the reserve ran
    out is refused. The last approval starts the remedy, and releases the refund in the same append where nothing
    is left to wait for.
37. The refund is released once, by the approval, the release of support or the waiver that was missing, and
    the event names which. When every effect is done the remedy ends in the same append.
38. Every step but the preview and the release of a return has a key of up to 200 characters, or 512 to try an
    effect again or to waive it. Sent again, to either host, it stores nothing and is answered from what the
    request is by then. Only the first step of two at once is stored: the other is 400 with the text of the event
    store, and can be sent again with its key.
39. An effect that Settlement or Payments has to tell of (the reserve, the refund, the settlement) cannot be
    waived. Support can only tell of its own release, at a time it may name.
40. The refund of a return is released while the return waits for inspection or its condition is disputed, and not
    beside a remedy or a proposal that can still become one.
41. Two facts of one effect and one moment are put in order by the names of what they came from. Where such a
    name has other letters than those of ASCII the answer is 500, and nothing is stored. The TypeScript stores
    it, and the native projection of support requests then stops at this request.
42. Evidence says what it is, one of eighteen kinds that the kind of request has to take, and in words. It ticks
    off each open item of the checklist that asks for its kind. A request that waited for the buyer goes on to the
    seller, or to support where the seller has no time to answer by, once nothing required of the buyer is open. A
    return that is told to have arrived gives its seller 72 hours to look at it.
43. A party sends evidence as an attempt, by rules 21 to 24, and with a time as `toISOString` writes it. Support
    sends it without a key, so what is sent twice is there twice, and a time as rule 20 has it. A body of support's
    that is no object is 400 with words of this host, where the TypeScript answers 400 without any.
44. A buyer or a seller opens a request as an attempt too, whose name makes the id of the request. The kinds that
    ask them for photos are opened with some, by the TypeScript API. The hours of the policy in force are written
    into the request, and a later policy leaves it alone.
45. An order has one open request at most. Its own stream names the one opened last, in the append that opens it, and
    whether that one is still open is read from its events. What the pages show as open is asked for in the same way,
    for requests from before orders had a stream. Of two at once one is stored, and the other is refused with the
    same words as one that comes later.
46. A kind that can only be opened for some days after the delivery is 503 `order-delivery-unknown` while the rows of
    the order's shipments can miss one.
47. A help page is confirmed for the revision that its row names, so one the policy got meanwhile still
    waits. The body is not read. One that waits for nothing is 404. Until the page has it, one more
    confirmation is stored each time it is sent, as in the TypeScript.
48. An action on an alert is `acknowledge` or `request-manual-payout-review`, with a note or without. Rules 11, 12,
    15 and 16 hold for it, by its own ids. What else a body holds is not looked at. An alert the queue does not
    have is 404, and one that is no candidate for a review is 400.
49. A page is outdated when the stream has an action after the one it showed. When the stream lacks the one it
    showed and has a later one, the page is outdated unless the queue has read them all and still shows what the
    page does.
50. To ask for a review holds the account's payouts first, and then stores the action. The reason is the note, or
    names the alert, and has at most 500 UTF-16 units. An account that is held already stays as it is. Nobody
    holds an account they belong to, which is 403, and while Identity cannot say which those are the answer is 503
    and nothing is stored.
51. Once the payouts are held, a later action by somebody else no longer refuses the review. When the answer is
    500 the payouts may be held without the action. The same request sent again finishes it, and holds nothing
    twice. When others decided about the hold each of four times the answer is 409 `conflict`.
52. A photo is told to the buyer and the seller of its case, and to staff whose account was given
    `support.evidence.any-case` beside their role. To anybody else the case is not there. Who asked and what was
    decided is recorded before the answer, also where it is no. Nothing is recorded of a case that is not there, nor
    of a guest who has no part in it. Where it cannot be recorded, nobody is told anything: 503
    `evidence_unavailable`.
53. A photo is one that evidence of the case names. One that is not named, not in the bucket, of another type or with
    another digest is 404 `not_found` with the same words. While the bucket cannot say it is 503.
54. An upload has a name of its own in `X-Support-Attachment-Operation-Id`, a length, and up to five photos of at most
    10 MiB. They are JPEG, PNG or WebP, by what they are and by what they say they are, and have at most 25 million
    pixels. Each is drawn anew, and what came is never kept.
55. Every step of an upload is stored before the bucket is asked. The same upload sent again, to either host, goes on
    from there and is answered as the first time. With other photos it is 503 `attachment_upload_failed`. Where the
    bucket did not say what became of a photo the answer is 503 `storage-unavailable`, and none is put again before
    somebody looked. Where it refused one, or has something else there, the upload has ended and its photos go.
56. Photos for a case that is not opened yet belong to the attempt that will open it, and to its order, kind and
    lines. The same upload for anything else is 400 `attachment_reference_unknown`.
57. Nothing is stored of an upload before all of its photos are drawn. Where one of them is refused, who asked is
    recorded all the same, and of an upload for a case to come what it is for. The TypeScript records both before it
    draws. No photo is begun 40 seconds after the first: 503 `storage-unavailable`.
58. A form that says it is `application/x-www-form-urlencoded` is 400 `invalid-multipart`, where the TypeScript finds
    no photo in it. One with more than 1 MiB beside its photos goes to the TypeScript API.

## Proof

`deployables/platform-api/__tests__/native-platform-operations-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.
