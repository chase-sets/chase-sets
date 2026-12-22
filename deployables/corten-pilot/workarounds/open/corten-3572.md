# [corten-run/corten#3572 A page opened from a link stays scrolled down in Chromium 148 and older, and Back can then miss its place](https://github.com/corten-run/corten/issues/3572)

Corten puts a page opened from a link at its top with the Navigation API's `scroll()`, which moves
nothing in Chromium 148 and older when the address has no fragment. The item then opens part-way
down, and Back to a longer result list lands hundreds of pixels from where the shopper left it.
`platform/src/ui/page_transition.js` scrolls to the top itself once such a navigation succeeds,
except for a `data-keep-place` link or form. Playwright 1.60 installs Chromium 148, so the browser
tests run this path.

When the pinned Corten runtime reaches the top there itself, or neither the browser tests nor
shoppers use Chromium 148 or older, delete `fromTop` and its scroll and this entry. Keep the
paginated item round trip in `e2e/search-scroll-restoration.spec.ts` passing.
