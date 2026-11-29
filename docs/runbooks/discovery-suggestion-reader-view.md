# Discovery suggestion reader view rollout

This is the ordering contract for a future host-managed rollout. The application
does not install or grant access to this view during startup or rebuild.

1. Deploy the rebuild writer that can rebind `public.discovery_suggestion_items`.
   With the view absent, the writer still swaps the two projection tables and
   leaves the view absent. Verify that all processes that can rebuild Discovery
   use the compatible writer before installing the view.
2. Install as the Discovery owner in a transaction using
   `installDiscoverySuggestionReaderView`. An operator-driven install must use
   the same transaction advisory lock with the key
   `discovery-suggestion-reader-view-lifecycle` **before** creating the view.
   The lock serializes the absent-to-present transition with rebuild. A raw
   `CREATE VIEW` outside this protocol is not safe.
   Verify the created view is owned by the Discovery writer and that schema
   access, default ACLs and inherited grants do not expose either table
   generation or grant the view to unintended roles. The helper sets no ACL.
3. Verify a replacement rebuild under the deployed writer before using the
   view for traffic. The view's identity and reader ACL must survive, the view
   must follow the newly active table, and the reader must not have direct
   access to either generation. Verify rollback of an interrupted rebuild
   keeps the old tables and view binding together. Check a fresh login and
   a login held open from before the rebuild to cover both connection lifetimes.
   During shadow population a restricted reader must still see the old view;
   during final publication it must wait rather than see uncommitted data.
4. For runtime rollback, first return traffic to the existing TypeScript API.
   Prefer a release that still has the compatible writer. Before rolling back
   to a release without it, detach the restricted consumer and remove the
   view under the same lifecycle lock. An older writer otherwise can leave
   the view on the retired table and fail on the next rebuild.

Read-only access should be to the security-barrier view, not the base or
shadow tables. It exposes item details only for active rows. It also exposes
distinct bare set codes, including codes found only on non-active items,
because the incumbent synonym lookup uses that membership. Verify the
deployed view's search plan and latency before enabling traffic; filtering
through a security-barrier view can change index use. No production login,
grant, ingress change or rollback is authorized by this runbook. The hosted
fixture uses a generated login and disposable database.
