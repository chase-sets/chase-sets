def valid_runtime_id($repository):
  if type != "string" then false
  else
    (if startswith("docker-pullable://" + $repository + "@") then
      ltrimstr("docker-pullable://" + $repository + "@")
    elif startswith($repository + "@") then ltrimstr($repository + "@")
    else sub("^(containerd|cri-o|docker)://"; "")
    end)
    | test("^sha256:[0-9a-f]{64}\\z")
  end;

def matches_pinned_image($expected; $declared):
  ($expected | split("@")[0] | sub(":[^/:]+$"; "")) as $repository
  | ($repository + "@" + ($expected | split("@")[1])) as $pinned_id
  |
  $declared == [$expected]
  and (.image == $expected or .image == ($expected | split("@")[0])
    or .image == ($expected | sub(":[^/@]+(?=@sha256:)"; ""))
    # Some CRI versions report the config digest in status.image. In this
    # shape, only the exact repository-qualified immutable imageID is proof.
    or ((.image | type == "string" and test("^sha256:[0-9a-f]{64}\\z"))
      and ((.imageID == $pinned_id) or (.imageID == ("docker-pullable://" + $pinned_id)))))
  and (.imageID | valid_runtime_id($repository));

def array_or_empty: if type == "array" then . else [] end;
def nonempty: type == "string" and length > 0;
def positive_int: type == "number" and . > 0 and . <= 2147483647 and floor == .;
def nonnegative_int: . == 0 or positive_int;
def surge_value: nonnegative_int or (type == "string" and test("^[0-9]{1,10}%\\z"));
def rollout_policy:
  select((.strategy == null or (.strategy | type == "object"))
    and (.strategy.type == null or (.strategy.type | type == "string"))
    and (.paused == null or (.paused | type == "boolean"))
    and (.minReadySeconds == null or (.minReadySeconds | nonnegative_int))
    and (.progressDeadlineSeconds == null or (.progressDeadlineSeconds | positive_int))
    and (.revisionHistoryLimit == null or (.revisionHistoryLimit | nonnegative_int)))
  | .strategy as $strategy
  | ($strategy.type // "RollingUpdate") as $kind
  | select(
      ($kind == "Recreate" and $strategy.rollingUpdate == null) or
      ($kind == "RollingUpdate"
        and ($strategy.rollingUpdate == null or ($strategy.rollingUpdate | type == "object"))
        and ($strategy.rollingUpdate.maxSurge == null or ($strategy.rollingUpdate.maxSurge | surge_value))
        and ($strategy.rollingUpdate.maxUnavailable == null or ($strategy.rollingUpdate.maxUnavailable | surge_value)))
    )
  | {
      type: $kind,
      rollingUpdate: (if $kind == "Recreate" then null else {
        maxSurge: ($strategy.rollingUpdate.maxSurge // "25%"),
        maxUnavailable: ($strategy.rollingUpdate.maxUnavailable // "25%")
      } end),
      paused: (.paused // false), minReadySeconds: (.minReadySeconds // 0),
      progressDeadlineSeconds: (.progressDeadlineSeconds // 600), revisionHistoryLimit: (.revisionHistoryLimit // 10)
    };
def revision: tostring | select(test("^[1-9][0-9]{0,9}\\z")) | tonumber | select(positive_int);
def apply_id: type == "string" and test("^staging-ingress-[1-9][0-9]*-[1-9][0-9]*\\z");
def apply_annotation: "chasesets.com/ingress-apply-id";

def identity: (.name | nonempty) and (.uid | nonempty) and .namespace == "ingress-nginx";
def owned_by($kind; $owner):
  [.metadata.ownerReferences | array_or_empty[] | select(.controller == true)
    | {apiVersion, kind, name, uid}] == [{apiVersion: "apps/v1", kind: $kind, name: $owner.name, uid: $owner.uid}];
def labels_match($labels):
  . as $actual | type == "object" and all($labels | to_entries[]; $actual[.key] == .value);
def ready_replicas($count):
  .spec.replicas == $count and (.metadata.generation | positive_int)
  and .status.observedGeneration == .metadata.generation
  and .status.replicas == $count and .status.readyReplicas == $count and .status.availableReplicas == $count;
def declared_controller: [.containers | array_or_empty[] | select(.name == "controller") | .image];

def strict_images($replicaSet; $declared; $expected):
  [.items[] | select(.metadata.deletionTimestamp == null)
    | if (.apiVersion == "v1" and .kind == "Pod" and (.metadata | identity) and .status.phase == "Running"
        and owned_by("ReplicaSet"; $replicaSet.metadata)
        and (.metadata.labels | labels_match($replicaSet.spec.selector.matchLabels))
        and (.spec | declared_controller) == $declared) then . else error("Unattributed controller Pod") end
    | .metadata as $pod
    | ([.status.conditions | array_or_empty[] | select(.type == "Ready") | .status] == ["True"]) as $podReady
    | [.status.containerStatuses | array_or_empty[] | select(.name == "controller")]
    | if length == 1 and $podReady
        and ($expected == null or (.[0] | matches_pinned_image($expected; $declared)))
      then .[0] | {pod: $pod.name, uid: $pod.uid, image, imageID, ready}
      else null end]
  | select(length > 0 and all(.[]; . != null and .ready == true
    and (.image | nonempty) and (.imageID | nonempty)))
  | select((unique_by(.uid) | length) == length and (unique_by(.pod) | length) == length)
  | sort_by(.uid);

def controller:
  $ARGS.named.selector as $selector
  | . as [$sample, $replicaSets, $pods]
  | $sample.deployment as $deployment
  | ($deployment.metadata.annotations[apply_annotation]) as $marker
  | ($deployment.spec.replicas | select(positive_int)) as $count
  | ($deployment.spec | rollout_policy) as $policy
  | ($deployment.metadata.annotations["deployment.kubernetes.io/revision"] | revision) as $revision
  | select(length == 3 and $selector != null
      and ($deployment | .apiVersion == "apps/v1" and .kind == "Deployment"
        and (.metadata | identity and .name == "ingress-nginx-controller" and .deletionTimestamp == null
          and .annotations["meta.helm.sh/release-name"] == "ingress-nginx"
          and .annotations["meta.helm.sh/release-namespace"] == "ingress-nginx")
        and .spec.selector == {matchLabels: $selector}
        and (.spec.template.metadata.labels | labels_match($selector))
        and ready_replicas($count) and .status.updatedReplicas == $count
        and (.status.unavailableReplicas // 0) == 0)
      and ($marker == null or ($marker | apply_id))
      and ($ARGS.named.applyId == null or $marker == $ARGS.named.applyId)
      and ($sample.digest | type == "string" and test("^[0-9a-f]{64}\\z"))
      and ($replicaSets.items | type == "array")
      and ($pods.items | type == "array" and all(.[]; type == "object" and (.metadata | type == "object"
        and (.deletionTimestamp == null or (.deletionTimestamp | type == "string"
          and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\\z")))))))
  # The Deployment controller finds the current template ignoring its injected hash label.
  | [$replicaSets.items[] | select(owned_by("Deployment"; $deployment.metadata))
    | select((.spec.template | del(.metadata.labels["pod-template-hash"])) == $deployment.spec.template)]
  | select(length == 1) | .[0] | . as $replicaSet
  | ($replicaSet.spec.template.metadata.labels["pod-template-hash"] | select(nonempty)) as $hash
  | select(.apiVersion == "apps/v1" and .kind == "ReplicaSet" and (.metadata | identity and .deletionTimestamp == null)
      and (.metadata.annotations["deployment.kubernetes.io/revision"] | revision) == $revision
      and .spec.selector == {matchLabels: ($selector + {"pod-template-hash": $hash})}
      and ready_replicas($count))
  | ($deployment.spec.template.spec | declared_controller | select(length == 1 and (.[0] | nonempty))) as $declared
  | ($pods | strict_images($replicaSet; $declared; $ARGS.named.expectedImage) | select(length == $count)) as $ready
  | {
      deploymentUID: $deployment.metadata.uid, replicaSetUID: $replicaSet.metadata.uid,
      revision: $revision, applyId: $marker, templateHash: $hash, replicas: $count,
      declaredImage: $declared[0], pods: $ready, manifestComparableDigest: $sample.digest, rolloutPolicy: $policy
    };

def release_tuple: {revision: (.revision | revision), chart, app_version, status};

def history:
  [$ARGS.named.inventory[0][] | select(.namespace == "ingress-nginx" and .name == "ingress-nginx")] as $listed
  | select(length == 1 and ($listed | length) == 1) | .[0]
  | select(type == "array" and length > 0 and length <= 3
      and all(.[]; ((.revision | revision) // null) != null and (.chart | nonempty) and (.app_version | nonempty)
        and (.description | nonempty) and (.status | nonempty)))
  | map(release_tuple + {rollbackTo: ((.description | capture("^Rollback to (?<target>[1-9][0-9]*)\\z").target | revision) // null)})
  | . as $history
  | select(.[-1].status == "deployed" and (.[-1] | del(.rollbackTo)) == ($listed[0] | release_tuple)
      and all(range(1; length); . as $i | $history[$i].revision == $history[$i - 1].revision + 1));

def transition:
  $ARGS.named.prior[0] as $prior
  | $prior[-1] as $baseline
  | ($prior | .[-1].status = "superseded") as $superseded
  | $ARGS.named.expected as $expected
  | .[-1] as $current
  | .[-2] as $attempt
  # Match the complete observed tail, including the baseline row and its status transition.
  | if $ARGS.named.outcome == "success" then
      select($current.revision == $baseline.revision + 1 and $current.rollbackTo == null
        and ($current | {chart, app_version}) == ($expected | {chart, app_version})
        and . == (($superseded + [$current]) | .[-3:]))
      | {result: "applied", attempt: $current.revision, revision: $current.revision}
    elif . == $prior then
      {result: "unchanged-baseline", revision: $baseline.revision}
    else
      select($current.revision == $baseline.revision + 2 and $current.rollbackTo == $baseline.revision
        and ($current | {chart, app_version}) == ($baseline | {chart, app_version})
        and $attempt.revision == $baseline.revision + 1 and $attempt.status == "failed" and $attempt.rollbackTo == null
        and ($attempt | {chart, app_version}) == ($expected | {chart, app_version})
        and . == (($superseded + [$attempt, $current]) | .[-3:]))
      | {result: "rollback-candidate", attempt: $attempt.revision, revision: $current.revision}
    end;

def bounded_string($max): if type == "string" then .[:$max] else null end;
def object_or_empty: if type == "object" then . else {} end;

def diagnostics:
  [.items[:40][] | objects
    | (.metadata | object_or_empty | .name | bounded_string(253)) as $pod
    | (.status | object_or_empty) as $status
    | ([$status.containerStatuses[]? | objects | select(.name == "controller")]
      | if length == 1 then .[0] else {} end) as $controller
    | ([.spec | object_or_empty | .containers | array_or_empty[] | objects | select(.name == "controller")]
      | if length == 1 then .[0].image else null end) as $declared
    | {
        pod: $pod,
        podReady: ([$status.conditions[]? | objects | select(.type == "Ready") | .status] == ["True"]),
        controllerReady: ($controller.ready == true),
        declaredImage: ($declared | bounded_string(512)),
        image: ($controller.image | bounded_string(512)),
        imageID: ($controller.imageID | bounded_string(512))
      }];

if $ARGS.named.mode == "history" then history
elif $ARGS.named.mode == "transition" then transition
elif $ARGS.named.diagnostic == true then
  select(length == 1) | .[0] | select(type == "object" and (.items | type == "array")) | diagnostics
else controller
end
