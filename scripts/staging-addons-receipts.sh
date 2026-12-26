#!/usr/bin/env bash
# Records what the staging cluster runs before and after an add-on apply, as receipts in EVIDENCE_DIR. Changes nothing
# in the cluster. For an ingress-only apply, "after" succeeds only if the receipts prove a new rollout, or that a failed
# apply left the ingress unchanged or rolled it back.
# Usage: staging-addons-receipts.sh before|after <release checkout>. Only an ingress-only run may use files of that
# checkout: a full run's release can be older than they are.
set -euo pipefail

record_releases() {
  list_helm_releases | jq '[.[] | {name, namespace, chart, app_version, revision, status}]' > "$1"
}

list_helm_releases() {
  local helm_version
  local -a status_flags=()
  helm_version="$(helm version --template '{{.Version}}')" || return "$?"
  case "$helm_version" in
    v3.*) status_flags=(--all) ;;
    v4.*) ;; # Helm 4 lists all statuses by default.
    *) echo 'Unsupported Helm version for release inventory.' >&2; return 1 ;;
  esac
  helm list -A "${status_flags[@]}" --output json
}

print_releases() {
  jq -r '.[] | "\(.namespace)/\(.name) chart=\(.chart) app=\(.app_version) revision=\(.revision) status=\(.status)"' "$1"
}

# Checks the bounded history against the release inventory in $1.
history_receipt() {
  helm history ingress-nginx --namespace ingress-nginx --max 3 --output json \
    | jq -es --arg mode history --slurpfile inventory "$1" -f ./scripts/staging-ingress-controller-receipt.jq
}

# Checks the stored payload of Helm revision $1. With $2, it must also carry that apply ID.
payload_receipt() {
  kubectl --namespace ingress-nginx get secret "sh.helm.release.v1.ingress-nginx.v$1" \
    --request-timeout=15s --output json 2>/dev/null \
    | node ./scripts/staging-ingress-helm-payload.mjs "$@"
}

load_balancer_receipt() {
  kubectl --namespace ingress-nginx get service ingress-nginx-controller --request-timeout=15s --output json \
    | jq -esc --argjson selector "$INGRESS_CONTROLLER_LABELS" \
      'select(length == 1) | .[0] | select(.spec.selector == $selector)' \
    | jq -es "$@" -f ./scripts/staging-ingress-load-balancer-receipt.jq
}

controller_objects() {
  kubectl --namespace ingress-nginx get "$1" --request-timeout=15s --output json \
    --selector app.kubernetes.io/instance=ingress-nginx,app.kubernetes.io/component=controller
}

controller_workloads() {
  kubectl --namespace ingress-nginx get deployment ingress-nginx-controller --request-timeout=15s --output json 2>/dev/null \
    | node ./scripts/staging-ingress-controller-template.mjs live \
    && controller_objects replicasets
}

# Reads the controller's workloads, then its Pods, from stdin.
controller_receipt() {
  jq -es --argjson selector "$INGRESS_CONTROLLER_LABELS" "$@" -f ./scripts/staging-ingress-controller-receipt.jq 2>/dev/null
}

capture_before() {
  mkdir -p "$EVIDENCE_DIR"
  record_releases "$EVIDENCE_DIR/helm-releases-before.json"
  print_releases "$EVIDENCE_DIR/helm-releases-before.json"
  if [ "$INGRESS_NGINX_ONLY" = "true" ]; then
    jq -e 'map(select(.namespace == "ingress-nginx" and .name == "ingress-nginx"))
      | select(length == 1) | .[0] | select(.status == "deployed") | {revision, chart, app_version}' \
      "$EVIDENCE_DIR/helm-releases-before.json" > "$EVIDENCE_DIR/ingress-nginx-release-before.json"
    if [ "$PREFLIGHT_ONLY" = "false" ]; then
      jq -e --arg expected "$EXPECTED_INGRESS_RELEASE" \
        '[.revision, .chart, .app_version] | join(",") == $expected' \
        "$EVIDENCE_DIR/ingress-nginx-release-before.json" >/dev/null
    fi
    history_receipt "$EVIDENCE_DIR/helm-releases-before.json" > "$EVIDENCE_DIR/ingress-nginx-history-before.json"
    pnpm --filter chase-sets install --frozen-lockfile --ignore-scripts
    baseline_revision="$(jq -er '.[-1].revision' "$EVIDENCE_DIR/ingress-nginx-history-before.json")"
    if ! before_receipt="$(payload_receipt "$baseline_revision")"; then
      echo 'Could not verify the exact baseline Helm payload; refusing to proceed.' >&2
      exit 1
    fi
    printf '%s\n' "$before_receipt" > "$EVIDENCE_DIR/ingress-nginx-template-before.json"
    load_balancer_receipt > "$EVIDENCE_DIR/ingress-nginx-load-balancer-before.json"
    { controller_workloads && controller_objects pods; } \
      | controller_receipt > "$EVIDENCE_DIR/ingress-nginx-controller-images-before.json"
  fi
}

capture_after() {
  inventory=false
  inventory_exit=0
  if record_releases "$EVIDENCE_DIR/helm-releases-after.json"; then
    inventory=true
    print_releases "$EVIDENCE_DIR/helm-releases-after.json"
  else
    inventory_exit=$?
  fi
  if [ "$INGRESS_NGINX_ONLY" = "true" ]; then
    load_balancer=unverified
    if load_balancer_receipt --argjson allowDrift true > "$EVIDENCE_DIR/ingress-nginx-load-balancer-after.json"; then
      load_balancer=drifted
      if cmp -s "$EVIDENCE_DIR/ingress-nginx-load-balancer-before.json" "$EVIDENCE_DIR/ingress-nginx-load-balancer-after.json"; then
        load_balancer=unchanged
      fi
    fi
    rollout=false
    version=false
    if [ "$APPLY_OUTCOME" = "success" ]; then
      if kubectl --namespace ingress-nginx rollout status deployment/ingress-nginx-controller --timeout=120s; then
        rollout=true
      fi
      if kubectl version --request-timeout=15s --output json \
        | jq -e '.serverVersion.gitVersion | select(type == "string" and length > 0)' \
        > "$EVIDENCE_DIR/ingress-nginx-kubernetes-version.json"; then
        version=true
      fi
    fi
    release=unverified
    attempt=
    controller_image_args=()
    # The marker is in the exact Helm revision's user values and the Deployment, not the Pod template.
    if [ "$inventory" = "true" ] \
      && expected_release="$(node --input-type=module -e '
        import { pinned } from "./scripts/doks-cluster-addons.mjs";
        const { releaseName, version, appVersion, controllerImage } = pinned.ingressNginx;
        process.stdout.write(JSON.stringify({chart: releaseName + "-" + version, app_version: appVersion, controllerImage}));
      ')" \
      && history_receipt "$EVIDENCE_DIR/helm-releases-after.json" > "$EVIDENCE_DIR/ingress-nginx-history-after.json" \
      && transition="$(jq -ec --arg mode transition --arg outcome "$APPLY_OUTCOME" \
        --argjson expected "$expected_release" --slurpfile prior "$EVIDENCE_DIR/ingress-nginx-history-before.json" \
        -f ./scripts/staging-ingress-controller-receipt.jq "$EVIDENCE_DIR/ingress-nginx-history-after.json")"; then
      attempt="$(jq -r '.attempt // empty' <<<"$transition")"
      if [ -z "$attempt" ] \
        || helm get values ingress-nginx --namespace ingress-nginx --revision "$attempt" --output json \
          | jq -es --arg id "$INGRESS_APPLY_ID" 'length == 1 and
            ($id | test("^staging-ingress-[1-9][0-9]*-[1-9][0-9]*\\z"))
            and .[0].controller.annotations["chasesets.com/ingress-apply-id"] == $id' >/dev/null; then
        release="$(jq -r .result <<<"$transition")"
        if [ "$release" = "applied" ]; then
          controller_image_args=(--arg expectedImage "$(jq -er '.controllerImage | select(type == "string" and length > 0)' <<<"$expected_release")" --arg applyId "$INGRESS_APPLY_ID")
        fi
      fi
    fi
    if [ "$release" = "unverified" ]; then
      echo 'Could not verify the pinned ingress controller or baseline in exact Helm history for this apply.' >&2
    fi
    baseline_digest=
    attempt_digest=
    attempt_receipt=null
    if [ "$release" = "applied" ] || [ "$release" = "rollback-candidate" ]; then
      if ! baseline_digest="$(jq -ers --slurpfile prior "$EVIDENCE_DIR/ingress-nginx-history-before.json" '
        select(length == 1) | .[0] | select(.revision == $prior[0][-1].revision and
          (.payloadDigest | type == "string" and test("^[0-9a-f]{64}\\z"))) |
        .digest | select(test("^[0-9a-f]{64}\\z"))' \
        "$EVIDENCE_DIR/ingress-nginx-template-before.json" 2>/dev/null)"; then
        baseline_digest=
        echo 'Could not verify the saved baseline Helm template digest.' >&2
      fi
    fi
    if [ "$release" = "applied" ]; then
      if ! attempt_receipt="$(payload_receipt "$attempt" "$INGRESS_APPLY_ID")" \
        || ! attempt_digest="$(jq -er '.digest' <<<"$attempt_receipt")"; then
        # Even valid partial stdout is not evidence after a failed read.
        attempt_receipt=null
        attempt_digest=
        echo 'Could not verify the exact attempted Helm payload.' >&2
      fi
    fi
    controller=false
    # Validate raw JSON before Bash's command substitution can discard NUL bytes.
    if pod_json="$(controller_objects pods | jq -esc 'select(length == 1) | .[0]')"; then
      if { [ "$APPLY_OUTCOME" != "success" ] || [ "$release" = "applied" ]; } \
        && { controller_workloads && printf '%s\n' "$pod_json"; } \
          | controller_receipt "${controller_image_args[@]}" > "$EVIDENCE_DIR/ingress-nginx-controller-images.json"; then
        controller=true
      else
        jq -es --argjson diagnostic true -f ./scripts/staging-ingress-controller-receipt.jq <<<"$pod_json" \
          > "$EVIDENCE_DIR/ingress-nginx-controller-diagnostics.json" || true
      fi
    fi
    if [ "$release" = "rollback-candidate" ]; then
      restored_revision="$(jq -er .revision <<<"$transition")"
      # Compare the controller template only, then confirm that bounded history still ends at that revision.
      if [ "$controller" = "true" ] && [ -n "$baseline_digest" ] \
        && restored_digest="$(helm get manifest ingress-nginx --namespace ingress-nginx --revision "$restored_revision" 2>/dev/null \
          | node ./scripts/staging-ingress-controller-template.mjs manifest)" \
        && [ "$restored_digest" = "$baseline_digest" ] \
        && jq -e --arg digest "$baseline_digest" --slurpfile prior "$EVIDENCE_DIR/ingress-nginx-controller-images-before.json" '
          .manifestComparableDigest == $digest and ($prior | length == 1 and .[0].manifestComparableDigest == $digest)' \
          "$EVIDENCE_DIR/ingress-nginx-controller-images.json" >/dev/null 2>&1 \
        && history_receipt "$EVIDENCE_DIR/helm-releases-after.json" 2>/dev/null \
          | cmp -s "$EVIDENCE_DIR/ingress-nginx-history-after.json" -; then
        release=verified-template-rollback
      else
        release=unverified
        echo 'Could not verify exact ingress controller template restoration on the observed Helm revision.' >&2
      fi
    fi
    if [ "$release" != "unverified" ] && [ "$release" != "rollback-candidate" ]; then
      jq --arg id "$INGRESS_APPLY_ID" --arg result "$release" '. + {applyId: $id, result: $result}' <<<"$transition" \
        > "$EVIDENCE_DIR/ingress-nginx-release-transition.json"
    fi
    if [ "$APPLY_OUTCOME" = "failure" ]; then
      images=unverified
      if [ "$controller" = "true" ]; then
        images=drifted
        if jq -e --arg release "$release" --slurpfile prior "$EVIDENCE_DIR/ingress-nginx-controller-images-before.json" '
          def baseline: {deploymentUID, applyId, templateHash, replicas, declaredImage, rolloutPolicy,
            images: (.pods | map({image, imageID}) | sort_by(.image, .imageID))};
          if $release == "unchanged-baseline" then . == $prior[0]
          else baseline == ($prior[0] | baseline) end' \
          "$EVIDENCE_DIR/ingress-nginx-controller-images.json" >/dev/null; then
          images=unchanged
        fi
      fi
      readback=unverified
      case "$load_balancer/$release/$images" in
        *drifted*) readback=drifted ;;
        unchanged/unchanged-baseline/unchanged) readback=unchanged-baseline ;;
        unchanged/verified-template-rollback/unchanged) readback=verified-template-rollback ;;
      esac
      jq -n --arg result "$readback" --arg service "$load_balancer" --arg release "$release" --arg images "$images" \
        '{result: $result, service: $service, release: $release, images: $images}' \
        > "$EVIDENCE_DIR/ingress-nginx-failed-apply-readback.json"
      echo "Failed staging ingress apply; bounded readback: ${readback}." >&2
      test "$readback" = "unchanged-baseline" || test "$readback" = "verified-template-rollback"
    else
      readback=unverified
      reason='rollout-evidence-unverified'
      if [ "$release" = "applied" ] && { [ -z "$baseline_digest" ] || [ -z "$attempt_digest" ]; }; then
        reason=helm-template-unverified
      elif [ "$load_balancer/$release/$controller/$rollout/$version" = "unchanged/applied/true/true/true" ]; then
        readback="$(jq -r --arg baseline "$baseline_digest" --arg attempted "$attempt_digest" \
          --slurpfile prior "$EVIDENCE_DIR/ingress-nginx-controller-images-before.json" '
          def pod_ids: [.pods[].uid];
          $prior[0] as $before
          | if .deploymentUID != $before.deploymentUID or .applyId == $before.applyId then "unverified"
            elif .manifestComparableDigest != $attempted then "unverified"
            elif .replicaSetUID == $before.replicaSetUID and .revision == $before.revision
              and .templateHash == $before.templateHash and pod_ids == ($before | pod_ids) then "unchanged-rollout"
            elif $baseline != $attempted and .replicaSetUID != $before.replicaSetUID and .revision > $before.revision
              and .templateHash != $before.templateHash
              and (pod_ids - ($before | pod_ids) | length) == .replicas then "new-rollout"
            else "unverified" end' "$EVIDENCE_DIR/ingress-nginx-controller-images.json")"
        if [ "$readback" = "new-rollout" ]; then
          reason=helm-template-changed-and-matched
        elif [ "$baseline_digest" = "$attempt_digest" ]; then
          reason=helm-template-unchanged
        elif ! jq -e --arg attempted "$attempt_digest" '.manifestComparableDigest == $attempted' \
          "$EVIDENCE_DIR/ingress-nginx-controller-images.json" >/dev/null; then
          reason=live-template-mismatch
        fi
      fi
      jq -n --arg result "$readback" --arg reason "$reason" --argjson attemptedTemplate "$attempt_receipt" '
        {result: $result, reason: $reason, attemptedTemplate: $attemptedTemplate}' \
        > "$EVIDENCE_DIR/ingress-nginx-success-readback.json"
      echo "Staging ingress apply readback: ${readback} (${reason})."
      test "$readback" = "new-rollout"
    fi
  else
    exit "$inventory_exit"
  fi
}

case "$#,${1:-}" in
  2,before) cd "$2"; capture_before ;;
  2,after) cd "$2"; capture_after ;;
  *) echo 'Usage: staging-addons-receipts.sh before|after <release checkout>' >&2; exit 64 ;;
esac
