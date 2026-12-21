# [corten-run/corten#3503 Expose a post-traversal stabilization signal for public page restoration](https://github.com/corten-run/corten/issues/3503)

The shared `platform/src/ui/page_transition.js` restoration currently observes the document and
layout root with `ResizeObserver` and re-applies a saved position when Corten reconciles a kept
page after `navigation.transition.finished`. The observer is bounded by the existing restoration
budget and is disconnected when the traversal settles or the layout aborts.

When the pinned Corten runtime exposes a post-traversal stabilization signal that runs after all
kept-page reconciliation, replace the observer and late-scroll re-kick with that signal and delete
this entry. Keep the paginated item-detail round trip and keyboard focus restoration evidence
passing, including delayed result rows and reduced motion.