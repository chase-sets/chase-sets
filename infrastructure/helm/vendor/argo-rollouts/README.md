# Pinned Argo Rollouts chart

This is the unchanged [upstream Argo Helm 2.41.0 release asset](https://github.com/argoproj/argo-helm/releases/tag/argo-rollouts-2.41.0).
The chart runs Argo Rollouts `v1.9.0`. The tag points at
`8796aeaa82428f96c3a20293f75a1a805f99d32b`; its Apache 2.0 license is included here.

The upstream release lists a 66,815-byte archive with SHA-256
`ff53d617efb369cd07acc595309e7fa73a602576375e0a52a78dab1e2d970df5`.
The full add-on installer checks that digest before running Helm. A checkout-local
archive keeps the existing release independent of expiring GitHub download redirects.
The ingress-only rehearsal does not need the Argo archive.

When deliberately changing the chart version, replace the archive with the official
release asset and update its version and digest in `scripts/doks-cluster-addons.mjs` together.
