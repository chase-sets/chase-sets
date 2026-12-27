# Catalog Item Imagery

Catalog owns the canonical image facts for a Catalog Item.

`image_urls` remain the ordered front-facing item images. `image_fallback` is separate so one shared fallback asset, such as a Pokemon card back, can be reused across many Catalog Items without becoming the leading front image.

## Image Fallback Usage

- `permanent`: the fallback is real item imagery. Discovery may use it when no front image exists or when a front image fails, and item detail may include it as a selectable gallery image.
- `loading-only`: the fallback is only loading presentation. Discovery may show it while a front image loads, but it must not be appended to selectable galleries or treated as the permanent item image.

## Optimized Variants

Fallback images carry the same variant map shape expected by UI image consumers:

```json
{
  "card": { "oneX": "...", "twoX": "..." },
  "detail": { "oneX": "...", "twoX": "..." },
  "thumbnail": { "oneX": "...", "twoX": "..." }
}
```

Product-line differences, such as English Pokemon cards, Japanese Pokemon cards, and sealed products, should be expressed by assigning the appropriate Catalog-owned fallback asset to each Catalog Item.

## Product Asset Presentation

Product Asset Set display variants preserve the visible collectible shape. Catalog keeps the imported source asset unchanged, then generates browser display variants from an alpha-preserving normalized source that trims empty outer padding before resizing.

A single card's display variants have the real card's rounded corners, whatever its source had. Catalog cuts them as transparency at each game's own size: 3.1 mm for Pokemon and One Piece and 2.7 mm for Magic and Lorcana, on a 63 mm card, and 1.5 mm for Yu-Gi-Oh!, on a 59 mm card. The first four are what providers' own cut pictures measure. No cut Yu-Gi-Oh! picture was found, so its value is an estimate from scans of real cards, which put it between 1 and 2 mm. A card's border is part of the card, so only transparent padding is trimmed from it, or a plain ground around a picture that is not card-shaped. A card picture that is still not card-shaped, and every sealed product, keeps the outline it came with. `productAssetShape` decides which kinds are a card. A variant's file name says whether it was made as a card's (`card-shape-v1`) or not (`trim-alpha-v1`); a card picture that is not card-shaped carries the first name too, so that it is not made again.

An existing Catalog Item's card gets its corners when its applied merge candidate is next processed. Catalog makes the variants again from the Item's own stored source, without asking the provider, once. The source, its hash and its provenance stay as they are. A picture that was removed, that sits beside another one, or whose variants Catalog did not name is left alone. If the stored source is missing or does not match its hash, the Item keeps the picture it has and the unit reports `asset-processing-failed`. An Item without an applied merge candidate keeps its picture until it is promoted again from another source image.

Consumers should treat Product Asset Set URLs as the preferred public item imagery. Discovery and other UI consumers should render those images with `object-fit: contain` and without decorative image borders, square backgrounds, or forced corner rounding around real product imagery. Empty states and loading-only fallbacks may use design-system surfaces because they are UI states rather than the physical collectible.
