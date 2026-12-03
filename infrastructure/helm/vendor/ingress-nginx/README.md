# Pinned ingress-nginx chart

This is the unmodified [upstream ingress-nginx 4.15.1 Helm release](https://github.com/kubernetes/ingress-nginx/releases/tag/helm-chart-4.15.1)
archive published by the Kubernetes ingress-nginx project. The associated source revision is
`0a5901f3c64f11e92e487799b8da3f00cca37515`; its Apache 2.0 license is included here.

The upstream Helm index records SHA-256
`3eff0bd18151d6e6b1c441463410571443dda1ac78292cb189346628de784f0c`.
The add-on installer verifies the archive before invoking Helm. Keeping the archive in the release
checkout makes the ingress step independent of expiring GitHub release download redirects.

This final chart runs controller 1.15.1. [Ingress NGINX is retired](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/),
and the [upstream end-to-end test matrix](https://github.com/kubernetes/ingress-nginx/blob/helm-chart-4.15.1/README.md#supported-versions-table)
ends at Kubernetes 1.35. Treat this pin as transitional. Rendering on 1.36 is not a substitute
for testing an in-place upgrade and serving behavior on the target Kubernetes version before production.

On a deliberate chart upgrade, replace the archive with the official release asset, independently
match its SHA-256 to the upstream Helm index, and update the chart version, archive digest, app
version, and rendered controller image reference in `scripts/doks-cluster-addons.mjs` together.
For a successful staging upgrade, the readback binds each ready controller's declared image to that
digest-pinned reference and records its runtime image ID. A platform-specific runtime image ID need
not equal the chart's image index digest. Rollback readback instead compares the observed baseline
controller images and IDs.
