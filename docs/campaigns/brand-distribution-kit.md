# Brand & Distribution Kit

Tracks issue #4086 (epic #4076, GTM & Founders Offer). One place for the repo-owned distribution assets — OG/social cards, the creator/press fact sheet, and reusable post templates — so every shared link and weekly drop is produce-not-design.

**Truth gate:** all copy in this kit, and any post derived from it, must stay inside the current rulings in [Offer Economics Claims Substantiation](./offer-economics-claims-substantiation.md). A claim marked Softened runs only in its softened wording; a claim marked Dropped does not run at all. When in doubt, quote the live pages (`/sales-fees`, `/founders`, `/press`) rather than paraphrasing numbers.

## OG / social link-preview cards

Committed 1200x630 PNGs in `bounded-contexts/public-presence/features/waitlist/ui/assets/`:

| Card | File | Used by |
|---|---|---|
| Default landing | `chase-sets-og-default.png` | `/`, `/help`, `/press`, any page without a more specific card |
| Per game (five) | `chase-sets-og-<game-slug>.png` | `/?game=<slug>` campaign variants (the roster links from #4082) |
| Founders offer | `chase-sets-og-founders.png` | `/founders` |

The previews use the design-system mark and [approved publisher examples](../../deployables/corten-pilot/public/FEATURED-PRINTS.md), not listings. Keep each print whole with its set, number, credit and independence notice. Use just the brand mark when no example is cleared for a game.

After changing the copy, palette or approved media, run `pnpm --filter @chase-sets/public-presence run generate:og-images` and then `node --import tsx deployables/corten-pilot/scripts/export.mjs` from the repo root. Commit the source PNGs and public copies together. The public app's page heads (`deployables/corten-pilot/public/src/home.rs`, `help.rs` and `policy.rs`) publish `og:image` and `twitter:card=summary_large_image`.

The renderer uses installed fonts (IBM Plex Sans, Segoe UI, Arial, then the system sans serif), not the site's web fonts. Check the renders at phone size for text fit, including the notice on every game card. Font metrics and PNG bytes can differ across machines.

Per-game share links for the weekly series: `https://chasesets.com/?game=pokemon` (also `magic-the-gathering`, `yu-gi-oh`, `disney-lorcana`, `one-piece-card-game`). Append the campaign's UTM parameters; the `game` parameter drives both the preselected signup form and the game-specific preview card.

## Creator / press fact sheet

Live at `https://chasesets.com/press` (source: `bounded-contexts/public-presence/features/help/domain/articles/creators-and-press.en.md`). Fee figures on it are live policy tokens, so the sheet can never quote a stale number. #4074 creator outreach should link the page rather than attach a copy — it updates itself when policy changes.

## Post templates

Placeholders use `{curly braces}`. Fill only from live sources: fee numbers from `/sales-fees`, offer terms from `/founders`, market stats from the pricing market pages. Never fill a placeholder with an internal or unpublished number.

### Weekly per-game data series (#4073)

> **This week in {game} on Chase Sets**
>
> {headline stat from the published market page, e.g. "Biggest mover: {card name} {+X%} this week"}
>
> Collect or sell {game}? Choose your games on the early access list: https://chasesets.com/?game={game-slug}

Rules: the stat must come from a published Chase Sets market page (produce, don't invent); one stat per post; no platform-comparison framing (Claim 1 is Softened).

### Founders offer draft

> Read the proposed Founders offer, including eligibility, benefits and limits: https://chasesets.com/founders

Rules: do NOT post "N founders already locked in" or any cohort-activity number until the offer-economics monitor reports a real non-zero cohort (Claim 1a is Dropped pre-launch). Describe the offer's terms only.

### Fees (Softened wording only)

> No listing fees, no fixed per-item charge on our published rate — you only pay when you sell.
>
> The live schedule (it's public, always): https://chasesets.com/sales-fees

Rules: no "half of what major platforms take", no "$25 cap", no named-competitor comparisons until the claims doc promotes Claim 1 to Substantiated.

### Order Protection (Substantiated)

> Every order includes Order Protection — funded at 1% of item value and never itemized as a separate buyer fee.
>
> How it works: https://chasesets.com/order-protection

### Graded cards (Softened wording only)

> We're starting with trading card singles, graded cards and sealed products like booster boxes and collection boxes. Selection will vary by game.

Rules: no "list your graded cards" self-serve call-to-action, and nothing about per-grade pricing or "PSA 10 market data" (neither exists).

### Access order

> Join the free waitlist at https://chasesets.com. Access is by invitation.

Rules: keep launch copy undated. Joining the list does not guarantee access. Never promise a launch date or a specific wave date.

## Operator follow-ups (creative production outside the repo)

These #4086 deliverables need design tooling or media production and are intentionally not code:

1. **X/Discord profile assets** — avatar (400x400) and banner (1500x500 X / 960x540 Discord) from the design-system brand mark and dark palette. The OG generator script is the palette/layout reference.
2. **Short-clip end-cards** — a 1-2s outro slate for video clips: brand mark, `chasesets.com`, undated access order. Same layout language as the OG cards.
3. **Product screenshots** — a small set of current-UI screenshots for the press kit, refreshed when the UI changes; host them where outreach can link them (not in this repo).
4. **Named founder bio + headshot** — the fact sheet ships with the (already-public) anonymous founder story; add a named bio and photo only as a deliberate publication decision.
5. **OG render spot-check** — after deploy, paste `/`, `/?game=pokemon`, `/founders`, and `/press` into X's card validator and a Discord channel to confirm the large-image previews render (the #4086 acceptance check).
