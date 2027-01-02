# Platform Helm Chart

This chart is the canonical DOKS runtime definition for the Chase Sets platform. It owns web, API, worker, bootstrap, runtime-secret, service, ingress, health, and rollout configuration. Durable DigitalOcean resources remain in their Terraform roots.

## Runtime Values

`runtime-values.json` is the checked-in, reviewable component and environment-key contract. `scripts/render-platform-helm-values.mjs` renders it into the chart baseline and adds environment overlays:

- `values.yaml` — preview-safe defaults;
- `values.staging.yaml` — staging capacity and public routes; and
- `values.production.yaml` — production capacity and runtime-profile controls.

Validate the generated contract with:

```bash
node scripts/render-platform-helm-values.mjs --check
pnpm exec vitest run scripts/render-platform-helm-values.test.mjs
```

The renderer must not read Terraform application configuration. Database endpoints and credentials enter Kubernetes through the environment-specific Secret exporter in the deployment workflow.

A service on the platform image can set `nativeHost.enabled`. Its pod then runs a
second container, `<component>-native`, with that service's Rust host: today only
[platform-api's](../../../deployables/platform-api/native/README.md), in every environment.
With no context named in its `env` it only relays. The host takes the component's port
and relays over loopback to the component's own container, which keeps
its name and probes and moves to `nativeHost.upstreamPort`. The Service, the ingress and the callers do not change.
On shutdown the host stops accepting after `drainDelaySeconds`, when the Service no
longer lists the pod, and the component starts its own drain after
`upstreamDrainDelaySeconds`. `kubectl exec` into such a pod needs `-c <component>`.
Setting `nativeHost.enabled` to false gives the port back to the component.

`nativeHost.alone` leaves the component's own container out. The host then refuses what it would relay. It is off
everywhere, and the chart refuses it outside a preview. `platform-kubernetes-deployment.mjs deploy --native-api-alone true`
sets it for the API and lets the host ask Stripe with the sandbox key of the preview's Secret, for a run of
`Platform Ephemeral Verification` ([runbook](../../../docs/runbooks/ephemeral-release-verification.md#the-api-without-node)).

`nativeHost.env` holds the host's own settings. `nativeHost.componentEnv` names settings of the
component that the host gets too, so a value or a secret keeps one source; a name the component does
not set stops the render. `nativeHost.componentEnvAs` does the same for a setting that the host knows by
another name, as in `NATIVE_STRIPE_SECRET_KEY: STRIPE_SECRET_KEY`: it refers to the same key of the same
Secret, and the host asks Stripe only where that is named. One name may not stand in both. With `componentEnv` the host also gets `HOSTS` (the component's Service name
and every ingress host with a path to it) and the certificate authority of the database it reaches.

`platform-api` runs with `MALLOC_ARENA_MAX=2`. The image library frees large buffers from several threads, and with
glibc's usual number of arenas the process holds on to more of that memory after each photo. Staging's
`platform-worker` has the same setting, for the pictures of a promotion; production's worker does not.

## Ingress And TLS

DOKS ingress always serves the live environment hostnames when `doksIngress.enabled=true`. In production the apex and `www` route to `public-corten`; on staging `www` routes to `public-corten` and the apex to `marketplace-corten`. `admin` routes to `admin-corten`, and marketplace hosts route to `marketplace-corten` (in production only when marketplace public exposure is enabled). A preview's `pr-<n>` and `pr-<n>-marketplace` hosts route wholly to `platform-api`, since no public or marketplace app runs in a preview. Provider webhooks, MCP, UCP, well-known, `/channel-connector`, and `/api` paths route to `platform-api` before web catch-alls.

ingress-nginx refuses request bodies over 1 MB by default, and that stays the limit for ordinary routes. Each `doksIngress.uploads` entry names one service, the routes there that take files and the largest body those routes accept, and renders its own Ingress on every host that already routes to that service. List the narrowest path that covers the upload, not a whole section: other forms under a listed path are held only by the app's own limit (2 MiB for a Corten form). Keep its paths more specific than the ordinary ones: ingress-nginx refuses a host and path that two Ingresses claim. When an app's own upload limit rises, raise the entry with it.

Staging uses cert-manager HTTP-01 for its live host certificate. Production uses the environment DNS-01 issuer for the live host set. Diagnostic `doks.*` hostnames are deliberately not routed or added to runtime certificates.

Preview namespaces use `pr-<number>.preview.chasesets.com` and copy the shared `preview-wildcard-tls` Secret from `cert-manager`; previews never request one certificate per PR.

## Deploy And Rollback

`scripts/platform-kubernetes-deployment.mjs` is the workflow command contract. It renders values, applies secrets, runs the Helm upgrade, waits for workloads and ingress, captures diagnostics, and provides release-health-compatible rollback targets.

The bootstrap component runs as a Helm hook and uses direct `BOOTSTRAP_*` database URLs for its session advisory lock. The API and worker use the query/listener topology exported from the durable platform root. Argo Rollouts remain environment-gated; enabling proportional exposure without DOKS ingress is rejected during rendering.

Cluster-scoped ingress, cert-manager, Argo Rollouts, and issuer resources live in [doks-ingress](../doks-ingress/README.md). Operator procedures live in [DOKS Platform Operations](../../../docs/runbooks/doks-platform-operations.md).

## Boundaries

This chart does not own the Kubernetes cluster, node pools, ingress controller installation, certificate issuer installation, DigitalOcean DNS, managed Postgres, Spaces, registry retention, or observability storage.
