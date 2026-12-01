[.items[] | select(.metadata.deletionTimestamp == null) | .metadata.name as $pod
  | ([.status.conditions[]? | select(.type == "Ready") | .status] == ["True"]) as $podReady
  | [.status.containerStatuses[]? | select(.name == "controller")]
  | if length == 1 and $podReady then .[0] | {pod: $pod, image, imageID, ready} else null end]
| select(length > 0 and all(.[]; . != null and .ready == true
    and (.image | type == "string" and length > 0) and (.imageID | type == "string" and length > 0)))
