# [corten-run/corten#3696 Kit Steps in a row wraps by name length on a phone, so marks do not line up and each line ends in a loose connector](https://github.com/corten-run/corten/issues/3696)

The four steps of a manual TCGplayer sync don't fit one line on a phone. [marketplace/src/views/channels_page.css](../../marketplace/src/views/channels_page.css) stacks them there, under `.sync-steps`, and drops the connectors. Delete those rules and the `SyncSteps` wrapper in `channels_page.rs` once a pinned Corten draws a row that doesn't fit well by itself.
