# Pinned ingress-nginx chart

This is the unmodified [upstream ingress-nginx 4.11.3 Helm release](https://github.com/kubernetes/ingress-nginx/releases/tag/helm-chart-4.11.3)
archive published by the Kubernetes ingress-nginx project. The associated source revision is
`f6456ea86c6c330e7cf401ade70ce1faa757265b`; its Apache 2.0 license is included here.

The upstream Helm index records SHA-256
`a9f371489a6c18042508c0b5c2ea669deaad7ccc08f37efc4522e336edda1c20`.
The add-on installer verifies the archive before invoking Helm. Keeping the archive in the release
checkout makes the ingress step independent of expiring GitHub release download redirects.

On a deliberate chart upgrade, replace the archive with the official release asset, independently
match its SHA-256 to the upstream Helm index, and update the version and digest in
`scripts/doks-cluster-addons.mjs` together.
