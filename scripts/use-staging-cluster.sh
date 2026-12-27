#!/usr/bin/env bash
# Points the rest of a workflow job at the staging cluster: writes a private kubeconfig, checks that the cluster
# answers, and only then exports KUBECONFIG. Needs doctl and DIGITALOCEAN_ACCESS_TOKEN.
set -euo pipefail
umask 077

kubeconfig="${RUNNER_TEMP}/chase-sets-staging.kubeconfig"
doctl kubernetes cluster kubeconfig show chase-sets-staging-doks > "$kubeconfig"
KUBECONFIG="$kubeconfig" kubectl get namespace kube-system --request-timeout=15s > /dev/null
echo "KUBECONFIG=${kubeconfig}" >> "$GITHUB_ENV"
