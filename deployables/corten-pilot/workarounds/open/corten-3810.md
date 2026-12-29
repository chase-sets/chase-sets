# [corten-run/corten#3810 A write that reads ClientIp and answers with its own page is reloaded instead of drawn, because the address keys the layout and the page it came from never read it](https://github.com/corten-run/corten/issues/3810)

Open. The pilot works around it where it is cited; remove the workaround and this file when the pin has a fix.

The workaround reads the visitor's address for every page and every write, so a write's own page has the key of the page it was sent from. A visitor whose address changes in between still gets a reload.

Cited in: [platform/src/session.rs](../../platform/src/session.rs)
