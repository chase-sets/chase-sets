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
  |
  $declared == [$expected]
  and (.image == $expected or .image == ($expected | split("@")[0])
    or .image == ($expected | sub(":[^/@]+(?=@sha256:)"; "")))
  and (.imageID | valid_runtime_id($repository));

def array_or_empty: if type == "array" then . else [] end;

def strict_images:
  $ARGS.named.expectedImage as $expected
  |
  [.items[] | select(.metadata.deletionTimestamp == null) | .metadata.name as $pod
    | ([.status.conditions | array_or_empty[] | select(.type == "Ready") | .status] == ["True"]) as $podReady
    | [.spec.containers | array_or_empty[] | select(.name == "controller") | .image] as $declared
    | [.status.containerStatuses | array_or_empty[] | select(.name == "controller")]
    | if length == 1 and $podReady
        and ($expected == null or (.[0] | matches_pinned_image($expected; $declared)))
      then .[0] | {pod: $pod, image, imageID, ready}
      else null end]
  | select(length > 0 and all(.[]; . != null and .ready == true
    and (.image | type == "string" and length > 0) and (.imageID | type == "string" and length > 0)));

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

select(length == 1) | .[0] | select(type == "object" and (.items | type == "array"))
| if $ARGS.named.diagnostic == true then diagnostics else strict_images end
