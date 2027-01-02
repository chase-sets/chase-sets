# Catalog Asset Storage

Catalog uses owned asset storage for approved provider-fed product imagery. TCGdex imports download the high quality `high.webp` card image as the source asset, generate normalized WebP variants, and record a Product Asset Set before recording a Source Observation. Promoted Catalog Items receive Chase Sets-owned Product Asset Sets plus compatibility image URLs, not provider asset URLs.

One Piece image evidence, and that of single Pokemon prints, is conservative by default:

| Source | Link as URI evidence | Rehost | Retain provider body or image bytes as evidence |
| --- | --- | --- | --- |
| Scrydex One Piece | Yes, when the approved API response contains an image URI and the provider-data signoff permits image evidence | Yes, only after Catalog downloads the image into a Product Asset Set | No |
| Scrydex Pokemon | Yes, for the single prints listed in `tcgdex/scrydex-print-pictures.json` | Yes, only after Catalog downloads the image into a Product Asset Set | No |
| Scrydex logos and symbols of sets and games | No | Yes, one picture at a time, when an operator names its address (see [Logos And Symbols](#logos-and-symbols)) | No |
| TCGplayer One Piece | Yes, when the approved provider path returns product image URI evidence | Yes, only after Catalog downloads the image into a Product Asset Set | No |
| Bandai official One Piece Card Game | Validation label only | No, unless a separate legal/source approval changes the source role | No |
| Fallback, community, or comparison sources | No by default | No | No |

Approved One Piece image URI evidence is retained as redacted audit evidence. The Product Asset Set stores the source provider key, source URL host, source URL hash, source content type, rehosting behavior, and the `catalog-product-image-retention-v1` policy. It does not store the full provider image URL inside the retained asset metadata.

## Variant Policy

Catalog stores browser delivery variants by pixel dimensions and device-pixel-ratio targets. Embedded DPI/PPI metadata is not used for web delivery decisions.

Each role's width is also a rendering contract. Product UI should render the role at its listed CSS slot and pass the matching `srcset`/`sizes` metadata so the browser can select a source whose intrinsic width is at least the rendered slot multiplied by device pixel ratio. Do not stretch a role beyond its CSS slot to fill a larger frame; use a larger role or add a new role when the design intentionally needs a larger rendered image.

| Role | Widths | Use |
| --- | ---: | --- |
| `thumbnail` | 96w, 192w | compact card thumbnails, cart line item art, admin rows |
| `search-card` | 160w, 320w | search and catalog cards |
| `catalog-detail` | 480w, 960w | item detail and admin review previews |
| `source` | natural | provenance and future regeneration |

All generated files are stored as `image/webp`, preserve aspect ratio, preserve alpha, and should be served with long-lived immutable cache headers. Display variants are generated from a normalized display source that trims transparent or near-empty edge padding before resizing. A single card keeps its whole border and has its corners cut as transparency; see [Catalog item imagery](../../bounded-contexts/catalog/docs/catalog-item-imagery.md). The original provider asset remains stored as the `source` variant for provenance and future regeneration.

Display variant object keys include both the source hash and the display-normalization fingerprint. When the normalization policy changes, new variant URLs are generated instead of overwriting immutable CDN objects with different bytes. The fingerprint is a hash of the decoded pixels the variants are made from. It does not cover the encoder settings, so a change to those alone also needs a new version name in the key. Variants made before a card's corners were cut are made again from the stored `source` object when the Item's applied merge candidate is next processed, so Catalog needs to read the bucket as well as write to it. The older variant objects stay in the bucket.

## Logos And Symbols

The logo and symbol of a set or a game belong to its Reference Record, for every product line. An operator with `catalog.manage` sets them, by `PUT /api/catalog/reference-records/{id}/artwork` or the agent tool `catalog.set-reference-artwork`:

```json
{
  "logo": "https://images.scrydex.com/pokemon/sv8-logo/logo",
  "symbol": "https://images.scrydex.com/pokemon/sv8-symbol/symbol"
}
```

A picture that is left out of the request stays as it is, and `null` takes it away. The only source is Scrydex, which approved the use in writing (recorded 2027-01-02): `https://images.scrydex.com/{pokemon|magicthegathering|onepiece|lorcana}/{set}-logo/logo` and `.../{set}-symbol/symbol`. Catalog downloads the picture, cuts transparent edges, and stores one WebP with its transparency, at most 640 pixels wide for a logo and 256 for a symbol. Pages show that copy and never Scrydex's.

**Look at each picture before you set it.** The set codes are Scrydex's own and distinguish upper and lower case. For a set it does not know, Scrydex answers with the logo of the game and status 200. Catalog knows those files by their hash and refuses them. It cannot tell when Scrydex gives a real set a file of its own that shows only the game's logo, as it does for Base Set (`pokemon/base1-logo`) and The Lord of the Rings (`magicthegathering/LTR-logo`). Leave the logo of such a set out.

Catalog refuses another host or path, a redirect, a file over 2 MB or 16 megapixels, and anything that is not a picture, with `400`. When Scrydex does not answer within 15 seconds or fails, the answer is `502` and the same request can be sent again. Nothing is changed in any of these cases. A file that Catalog already has for that picture is not stored again, and the same request again records nothing. A picture that is replaced or cleared keeps its file in the bucket until somebody deletes it, and so does one that was stored by a request that then failed.

A change can take up to ten minutes to show in the list of sets, because that list is kept as a whole between two counts, and a browser may show its own copy for a few minutes more. The page of a set shows it as soon as Discovery has read the event.

## Retention And Removal

Production and staging Product Asset Sets are retained while referenced by a Source Observation, Catalog Item, or downstream projection. Preview assets expire after 90 days through the preview bucket lifecycle rule. Staging and production do not expire automatically because product imagery is catalog truth once promoted. DigitalOcean Spaces buckets are private at the bucket ACL level; Catalog writes each public object with object-level `public-read`, and public delivery goes through the environment CDN custom domain.

Takedown, source revocation, or policy/legal removal requests use the Catalog asset takedown path:

1. Freeze new imports or promotions for the affected provider/unit if the source approval is in doubt.
2. Locate Product Asset Sets by source provider key, source URL hash or host, source hash, storage key, public URL, Catalog Item id, or Source Observation id.
3. Remove the Catalog Item image URLs and Product Asset Sets through Catalog commands so projections drop the public references.
4. Delete the source and generated variant objects from the environment bucket/CDN origin. For a Catalog Item, delete everything under `catalog/items/{catalogItemId}/product-image/`: variants made by an earlier normalization policy stay public there and no Product Asset Set names them any more. For the logo or symbol of a set or a game, set that picture to `null` first. Then, under `catalog/reference-artwork/{referenceRecordId}/`, delete only the objects whose names begin with `logo-` or with `symbol-`, whichever was cleared. Delete both only when both were cleared, because the other picture is still shown.
5. Record redacted audit evidence with the source provider key, Catalog-owned storage keys or hashes, actor, reason, and removal timestamp.

The target removal SLA is 30 days after an approved takedown/removal request, or sooner when legal/security requires it. Do not retain provider image bytes, screenshots, raw payload bodies, cookies, seller/account facts, prices, inventory, quantities, listings, or provider console captures in issue comments, fixtures, logs, metrics, traces, PR bodies, or UAT evidence.

## Local Development

Local development uses filesystem-backed storage by default:

```bash
CATALOG_ASSET_STORAGE_KIND=filesystem
CATALOG_ASSET_LOCAL_ROOT=../../artifacts/catalog-assets/platform-api
CATALOG_ASSET_PUBLIC_BASE_URL=http://localhost:6192/catalog-assets
```

`CATALOG_ASSET_PUBLIC_BASE_URL` should point at the profiled `platform-api` serving the same local storage root. If it is omitted, the API uses its configured `PORT` and `/catalog-assets`.

## Shared Environments

Preview, staging, and production use separate DigitalOcean Spaces buckets with Standard Storage and CDN-backed custom domains:

| Environment | Bucket | Public base URL |
| --- | --- | --- |
| `preview` | `chase-sets-preview-catalog-assets` | `https://assets.preview.chasesets.com` |
| `staging` | `chase-sets-staging-catalog-assets` | `https://assets.staging.chasesets.com` |
| `production` | `chase-sets-production-catalog-assets` | `https://assets.chasesets.com` |

PR previews share the preview bucket and CDN domain. The PR-specific platform Terraform states consume that shared asset storage and must not own it directly.

Shared environments use DigitalOcean Spaces through the S3-compatible adapter:

```bash
CATALOG_ASSET_STORAGE_KIND=s3
CATALOG_ASSET_S3_BUCKET=chase-sets-production-catalog-assets
CATALOG_ASSET_S3_REGION=nyc3
CATALOG_ASSET_S3_ENDPOINT=https://nyc3.digitaloceanspaces.com
CATALOG_ASSET_PUBLIC_BASE_URL=https://assets.chasesets.com
CATALOG_ASSET_S3_ACCESS_KEY_ID=...
CATALOG_ASSET_S3_SECRET_ACCESS_KEY=...
```

Production rejects filesystem-backed Catalog asset storage. The `infrastructure/digitalocean/catalog-assets` Terraform root owns bucket permissions, CDN policy, managed certificates, and CDN custom domains. The staging CDN DNS record is also declared in `infrastructure/digitalocean/environment-dns` because `assets.staging.chasesets.com` lives inside the delegated `staging.chasesets.com` child zone. Catalog owns only the provider import decision and the public URL it stores.

The CDN custom domain is required, not cosmetic. If an asset URL works through the direct Spaces origin but fails through `assets.<environment>.chasesets.com`, verify that `doctl compute cdn list` contains the environment custom domain and that DigitalOcean DNS has a CNAME from that custom domain to the CDN endpoint. Staging reset verifies both after recreating catalog assets, and platform staging/production smoke checks verify the configured `CATALOG_ASSET_PUBLIC_BASE_URL` over HTTPS with a protected-root `403`.

Bucket-root and CDN-root listing must stay private. An anonymous request to the bucket root, for example `https://chase-sets-staging-catalog-assets.nyc3.digitaloceanspaces.com/`, should return AccessDenied while a known object URL under `https://assets.staging.chasesets.com/` still renders. The staging reset workflow deliberately disables the Terraform `prevent_destroy` guard in its ephemeral checkout before recreating staging catalog assets; do not copy that bypass into ordinary plans or production changes.

## Object Keys

Provider-normalized assets use deterministic keys under:

```text
catalog/source-observations/{providerKey}/{languageCode}/{externalKey}/{role}-{width}w-{density}x-{sourceHash12}.webp
```

The source asset uses:

```text
catalog/source-observations/{providerKey}/{languageCode}/{externalKey}/source-{sourceHash12}.webp
```

The logo or symbol of a Reference Record uses, with a hash of the source file and one of the stored file:

```text
catalog/reference-artwork/{referenceRecordId}/{logo|symbol}-{sourceHash12}-{storedHash12}.webp
```

The source hash keeps replay/idempotency stable while allowing a future provider image change to produce new object keys for review.

## Failure Policy

- If an approved provider does not provide an image, the observation records no image URLs. The Pokemon sets whose pictures TCGdex doesn't name, below, are the exception.
- If an approved provider provides an image but download, processing, or storage fails, the observation fails and should be retried.
- A Magic, Yu-Gi-Oh! or One Piece Merge Candidate whose picture fails is still promoted, with the `asset-processing-failed` diagnostic. The worker logs one `catalog.promotion-picture.failed` line with the Catalog Item, the provider and the refusal code. A later promotion that changes nothing on the card, because it still gets no picture, says why in the card's outcome: no file, no picture in the answer, too large, too slow, a redirect Catalog does not follow, or no answer. Promoting the candidate again tries the picture again, but only for a draft or active Item that has no picture, by address or as an asset, and whose assets were never set before. So it never replaces a picture an operator gave the Item. A new Pokemon card is promoted without the picture its record names only when TCGdex answers 404 for it. When TCGdex cannot answer (a refused or dropped connection, no complete picture within 15 seconds, 408, 429 or 5xx), the job tries the candidate again, five times in all, with a growing pause. After that, and for any other failure, the candidate fails and stays ready to be promoted again. An already published Pokemon card reports the failed picture and is tried again the next time its candidate is promoted. A Lorcana picture that fails always fails its candidate.
- For some Pokemon cards TCGdex has a picture but its record names none: six gallery sets, whose pictures are under the main set, Shining Legends (`sm3.5`) and Dragon Majesty (`sm7.5`), whose folders have no dot, some of the `svp` and `mep` promos, and the Japanese sets `S8b`, `S12a`, `SM8b`, `SM12a`, `SV5M` and `SV8`. Catalog works out the address from the list in `tcgdex/card-corrections.ts`. At such an address any answer that isn't a picture, such as 404, 403 or a page, means TCGdex has none: the card is promoted without one, and a card that already has a picture keeps it. When TCGdex cannot answer, the card is tried again as above. If a later record names a picture, a card without one gets that. Import such a set again and promote its candidates again to give draft and published cards without a picture theirs.
- pokemon-tcg-data has pictures of 361 English Pokemon cards that TCGdex has none of. `tcgdex/pokemon-tcg-data-pictures.json` lists each with its number, its name and its file. The card keeps its TCGdex record; only its picture comes from `images.pokemontcg.io`. A card whose name is no longer the listed one gets no picture from there. TCGdex's own picture, once a record names one, comes first. That project has ended and its host may stop answering. So any failure to fetch or read a picture there, also a refused connection or 5xx, counts as no picture: the card is promoted without one and the next promotion asks again. Only an endless redirect still fails the card. The copies Catalog stored stay.
- Some English Pokemon cards were printed in several looks that TCGdex has one picture for: the editions of Base Set, and the foil patterns of some newer sets. `tcgdex/scrydex-print-pictures.json` lists the prints that Scrydex has a picture of their own for, by set, number and variant. The card keeps its TCGdex record; only the picture of that print comes from `images.scrydex.com`, as a copy in Catalog's own storage. Chase Sets has Scrydex's written approval of 2027-01-02 for this. No page loads a picture from Scrydex's hosts, so the admin review shows none for such a record. A print that is listed as `null` is the one TCGdex's picture shows. One listed with `like` shows the print most like it, and its record says so. Scrydex answers a file it does not have with the back of a card, which counts as no picture. To add prints, look at each file first, add them to both copies of the list, import the set again and promote its candidates again: an Item that still shows its card's one picture from TCGdex gets its print's own in its place. An Item with a picture an operator set or removed stays as it is, and so does any Item whose new picture cannot be fetched.
- YGOPRODeck lists the artworks of a Yu-Gi-Oh! card without saying which print shows which. A card with one artwork gets YGOPRODeck's picture. A print of a card with several gets the scan of that print YGOJSON names, from `ygoprodeck/ygojson-pictures.json`: the card's name, the print code and the rarity must all be the listed ones. The card keeps its YGOPRODeck record; only its picture comes from `ms.yugipedia.com`, which redirects to `img.yugipedia.com`. Catalog asks that second host only through such a redirect. A print not on the list has no picture, because another print's artwork could be wrong. The list was taken on 2027-01-01, so prints released later are not on it.
- Catalog asks only the picture hosts it knows for a provider, listed in `picture-hosts.ts`, and checks a redirect the same way before following it. A picture anywhere else is not asked for, and its address is never written to a Catalog Item. A new card or product is promoted without a picture and without a diagnostic. An existing one keeps the picture it has while its other facts are refreshed, unless it shows an address that is refused now: that address is taken away. The worker logs the same `catalog.promotion-picture.failed` line with `errorName` `PictureHostRefusedError`. If a provider has moved its pictures, add the new host there and promote again.
- A picture address an operator set or removed stays that way when a record or a Merge Candidate refreshes the Item. The Item's other facts are refreshed, its stored pictures stay as they are, and the provider is not asked for a picture. To let the provider's picture be refreshed again, set the address back to one of the Item's own stored pictures.
- An Observation Pack capture asks the same hosts only. It leaves any other picture out of the pack and prints how many as `refusedImageReferences`. A capture with no picture on a known host makes no pack.
- Re-imports of the same source image use the same deterministic object keys.
- Discovery and downstream contexts should continue using the previously projected Product Asset Set until a new Catalog asset event projects successfully.
- Preview assets expire after 90 days through the preview bucket lifecycle rule. Staging and production assets do not expire automatically.
