# [corten-run/corten#3408 Back restores scroll but loses keyboard focus on the link that opened an item](https://github.com/corten-run/corten/issues/3408)

Browser Back restores the results' scroll position but leaves keyboard focus on the page body. The marketplace's [resultFocus](../../marketplace/src/views/search.js) remembers the keyboard-opened title link for that history entry. After traversal it focuses the same visible link without scrolling, only if nothing else has focus.

When the pinned Corten runtime restores focus itself, delete `resultFocus`, its `opened` map, the `ResultRows` connection in [search_page.rs](../../marketplace/src/views/search_page.rs) and this entry. Keep the corrected-query, paginated and mobile Back tests passing without refocusing the link in the tests.
