# TCGplayer Price Signals

This note defines the Pricing-owned ingestion boundary for TCGplayer market data admitted by the `@chase-sets/tcgplayer-market-observations` contract. Pricing consumes reduced secondary product rows and never contacts TCGplayer or holds provider credentials.

The upstream extension owns provider access and reduction. Pricing receives only the contract's secondary rows, not provider response objects or seller identity:

- `contracts/tcgplayer-market-observations/index.ts`

## Ownership

Pricing owns TCGplayer market price points, latest sales, listing snapshots, price history, algorithm diagnostics, and recommendation evidence. Catalog owns item identity and external Product reference links. Marketplace and Inventory are not mutated by price signal ingestion.

## Signal Shape

Each TCGplayer signal is keyed by:

- `provider_key`: `tcgplayer`
- `external_key`: `sku:<skuId>`
- `catalog_item_id`: projected from Catalog external Product reference events
- `catalog_product_key`: derived from Catalog Item plus selected options
- `observed_at`: the ingestion observation time

The Pricing record stores:

- `status`: `current`, `stale`, or `missing-price`
- `market_price_amount`, `lowest_price_amount`, `highest_price_amount`, and `price_count` from price points
- `calculated_at` from the automation-app price point
- `source_payload` containing only the price point; admitted secondary rows are mapped into logged typed evidence tables and are never copied into this replayable JSON blob
- `recommendation_payload` containing algorithm output or diagnostics

Unmapped SKU references are not recorded as price facts. They remain unresolved ingestion outcomes until Catalog links `tcgplayer:sku:<id>` to a Catalog Product selection.

## Capture order and privacy

Pass scheduling and revision freezing belong to the Pricing pass slice, not the mapper or capture commit. The mapper receives the frozen signal, observation and stat-hygiene revisions together with Catalog-admitted secondary rows and their executed posture. Invalid observation policy produces a configuration-invalid capture header; the mapper does not schedule requests or signal writes.

The extension-assigned `sellerOrdinal` is carried through the reduced row and is the only seller grouping key Pricing uses. Durable Listing Ask Depth retains that capture-local ordinal with condition and delivered amount; it is neither a seller identity nor stable across captures. Money strings are scaled to integer cents before delivered-price comparison or dedupe. Coverage stays explicit: a cap, page-budget stop, total mismatch, or unsafe continuation never becomes complete. The five provider-evidence tables are logged and permanent. The Catalog product-reference input alone is replayable and unlogged; subscription version 6 replays historical links from its own checkpoint while version-5 workers remain on their disjoint checkpoint.

Capture headers record the executed C0 posture (without its timeout) separately from the frozen Pricing policy revision. `authenticatedRequest` is derived from endpoint `credentialsMode`, and `ownSellerExclusionApplied` is always false because Pricing does not perform provider filtering. Capture commits run on the caller's transaction, preserve immutable replay and newer-only watermarks, and do not read or advance the market-capture cursor; the pass owns cursor advancement.

Endpoint status, HTTP status class, timestamps and coverage are copied from the admitted observation. They record facts, not inferred transport or authentication causes. Pricing does not reconstruct provider response diagnostics, raw responses, seller identity, cookies or credentials.

## Seller-private evidence

[#12496 Admit seller-private TCGplayer market evidence from the seller's connector](https://github.com/chase-sets/chase-sets/issues/12496) adds a second, separate path. A seller's own paired extension reads market prices for that seller's products. Chase Sets servers still never contact TCGplayer or hold its credentials.

- **Request binding.** Channels issues each request to one connection, pairing and grant, with the products to read, the endpoint policy (posture) and the currency. It admits one answer per request, under that same grant, before the request expires: exactly the requested products under the same posture, with endpoint times between issue (less two minutes of clock skew) and admission. An identical retry is acknowledged without a second fact. A different second answer, an unissued request, a replaced or revoked grant, a paused connection and another signed-in TCGplayer account are refused. Requests are bound to the grant ID, not its revision: a token refresh keeps outstanding requests answerable, while replacing or revoking the grant refuses them.
- **One seller per connection.** Market evidence and the order history import share one connection-level binding to the connection-salted digest of the seller key. Whichever reports first sets it, in a single upsert under the binding row lock. Either path then refuses another signed-in seller, and the mismatch is recorded so the seller's status reads "This browser is signed in to a different TCGplayer seller than the one connected". The bound seller's next report clears it.
- **Which cards.** In-stock cards linked to a TCGplayer product, whether their listing is a draft, paused, on sale or not
  made yet. The SKU to read is one Inventory matched in the seller's newest Live export, or one from Catalog or the
  connection's own listings. Cards on sale come first, then the ones whose copies are worth most at the seller's own
  prices. A card that sells out or is no longer matched is not asked for again. When Inventory can't answer, only the
  SKUs Channels already knows are used.
- **Pace.** The wait for the next request counts from the last answer, not from its request: twice the time its pages take at the pace the extension starts with, or 15 minutes when any card's read failed or contradicts itself (`unknown` or `inconsistent` coverage). Such a read does not count as one, so the card stays due. A request without an answer expires 15 minutes after it was issued. A card's first read takes up to 100 of its latest sales. Later reads, no sooner than 20 hours after the last, take only the newest page of 25, and Channels publishes only the sales it has not published before, plus a day of overlap for sales listed late. A sale that two reads saw unchanged is counted once; one TCGplayer corrected in between, with the same time and another price or condition, counts as a second sale. A card gets a full read again after 90 days, or when its newest page did not reach back to the newest known sale. Channels keeps when each card was last read and the time of its newest sale, not the sales. An answer too large for one event is published as several events of the same request, split between its products.
- **What is read.** Recent sales are read with the seller's TCGplayer sign-in, and the cheapest asks without it. The session stays in the browser. A seller's own pricing tool notes that TCGplayer shows someone who is not signed in only the five newest sales, and reports five as the total; Chase Sets has not checked that. So an answer with exactly five sales in all is never taken as complete: Channels publishes it with `unknown` sales coverage, which sets no price, and keeps the card due for a full read. Its asks are used. The seller's connection page counts such cards. Listings with their own photo, and their sales, are left out as a kind, because they are often another card under this one's name, such as another language at a fifth of the price. Asks are read cheapest first and only a few pages of them, so when Inventory matched all the seller's in-stock SKUs of a card to one printing or one language, the asks are read in that one alone. The request says so in its own response header, because an installed extension refuses a request with a member it doesn't know; one that ignores the header reads the asks of every printing, which hold the wanted ones too. The admitted event names that printing and language, Pricing keeps them with the capture, and a SKU of another printing or language gets no price from such a read. Sales are read of every printing in one list of at most 100.
- **Bounded numbers.** Before anything is appended, every number must fit the seller's projection: sale quantity 0 to 100,000, provider product IDs within Postgres integer, and amounts (including price plus shipping) within numeric(12,2). One out-of-range row refuses the whole answer.
- **Own listings.** The extension drops the signed-in seller's listings before numbering the other sellers, and must say so. The server refuses a submission without that statement. The server cannot inspect seller identity, so this rests on the extension's reduction.
- **Private scope.** Channels publishes `channels.seller-market-evidence.admitted` under a pseudonymous subject. Pricing resolves the subject to its seller through the Channels `sellerMarketEvidenceSubjects` host port and projects it into `pricing_seller_market_*` rows keyed by seller. The repricing engine reads those rows only for the evaluated seller, builds an in-memory curve, and prefers it only while the evidence is fresh and meets the existing demand-curve sample gates. It never writes `pricing_demand_curve_versions`, shared estimates, rollups, trades or public pages. A guard test enforces this.
- **Own sales.** TCGplayer lists the seller's own sales among recent sales without saying whose they are. Under [ADR 0028](../../../docs/adr/0028-own-sale-evidence-boundary.md) recorded own TCGplayer sales are matched to market sales with the same Catalog item, quantity, unit price and currency, sold within a day of each other, and the matched market sales are removed. This is a heuristic: market sales carry no stable ID, so a match is a likely pairing, not proof. Within each quantity and price group both lists are walked in time order and each own sale takes the earliest unmatched market sale in reach, which removes as many market sales as any pairing could and never removes one twice. Own-Sale Observations stay in their own model, so no sale is counted twice. A stranger's sale that matches on all of those is removed too; the read errs toward less evidence, never double counting.
- **Retention and deletion.** Requests are swept a week after they expire. Disconnect deletes the connection's requests, subject and seller binding in the disconnect transaction, so Pricing stops resolving the subject at once, and queues the subject alone. A Channels worker pass publishes `channels.seller-market-evidence.withdrawn` for queued subjects within about a minute, in its own transaction and batched across connections, so the disconnect transaction never writes the permanent event; until then the rows already projected stay readable. Pricing deletes that subject's rows and records a withdrawal watermark, so a replayed admission recorded at or before it stays out; with the subject gone from Channels it would resolve to no one anyway. Account closure is terminal: Channels deletes the account's requests, subjects and bindings and refuses it any later request or answer, and Pricing deletes all its rows and ignores every later admission for it, whatever its recorded time. Pricing deletes a card's asks once a read more than a day newer has seen its listings, because only the newest asks are used. A read whose listings have `unknown` or `inconsistent` coverage deletes none. It sweeps captures (with their sales and any asks) 180 days after capture and never projects evidence older than that, and sweeps withdrawal watermarks a day after that. The events stay in the permanent event ledger, so they carry no account, connection, user or seller identifier: they are recorded by the Channels worker identity and name only the subject. `sellerMarketEvidenceDataClasses` in Channels `connector-feed/domain/retention.ts` lists every store and the fields allowed to persist.
- **Curve and repricing use.** The extension executor remains the only issuer/reader of TCGplayer requests. During a seller's repricing round, fresh admitted evidence is evaluated in memory with the demand-curve policy's history and freshness horizon. The curve uses every sale of the SKU's printing and language, in all conditions the policy orders, each scaled to the SKU's own condition; sales of listings with their own photo are left out. It needs two sales. The shared curve's gates (three sales, an effective sample, trimmed extremes) are for prices everyone sees and don't apply. How often the card sells is counted over the time the reads really covered: a complete read covers the whole history, one cut off covers the time back to its oldest sale, and a gap between two reads covers nothing. When the asks were only partly read, a price above the last ask read has no known competition; the goal prices only while no such price could earn more, and otherwise answers `curve-feature-missing:storeWinShare`. An answer that contradicts itself never sets a price (see below). A stale, incomplete or insufficient capture falls back to the shared staff-path curve. The private source marker is carried on the seller's repricing trace and rendered on the Pricing activity page; no seller action is required.

## Answers that contradict themselves

[#14412 Don't price a card from a TCGplayer answer that contradicts itself](https://github.com/chase-sets/chase-sets/issues/14412): coverage `inconsistent` or `unknown` never sets a price, for a seller's own evidence and for the shared curves alike. `domain/answer-coverage.ts` holds the rule.

- Sales, listings and history are judged apart, each by its own coverage. Good sales still count when the listings of the same answer contradict themselves.
- The newest answer with good listings is used, while it is within the demand-curve policy's freshness limit. Without one, a seller's private curve is not built, as for a card never read, and a shared curve knows no competitors.
- The capture, its sales and its asks stay on record. Weekly buckets and daily listing snapshots keep one row per week and per day, so such an answer writes neither and cannot replace a good one.

## Algorithm Decisions

- Port: time-decayed percentile calculation from `getSuggestedPriceFromLatestSales.ts`, after extracting it from direct TCGplayer fetching and category-filter repository calls.
- Adapt: condition normalization and supply-adjusted time-to-sell, because Chase Sets selected options and supply models must be the source of product-condition semantics.
- Retire: direct listing mutation or seller automation side effects from the automation app. Pricing recommendations must remain proposed evidence until an explicit Marketplace workflow applies them.
- Keep out of Catalog: market price, latest sales, listings, price history, seller identifiers, listing quantities, and recommendation output.
