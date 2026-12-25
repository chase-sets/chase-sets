# [corten-run/corten#3730 A stacked kit Table hides a select-all checkbox in its head on a phone, but keyboard focus still lands on it](https://github.com/corten-run/corten/issues/3730)

Admin's catalog lists start with a select-all box. [admin/src/catalog/views/list_page.css](../../admin/src/catalog/views/list_page.css) draws the head again on a phone when it holds that box, and clips its other cells. Delete that `thead:has(input...)` block once a pinned Corten keeps a head with a checkbox in view.
