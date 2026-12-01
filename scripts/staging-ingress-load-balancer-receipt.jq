def optional($type): . == null or type == $type;

def service_shape:
  type == "object" and .apiVersion == "v1" and .kind == "Service"
  and (.metadata | type == "object"
    and .name == "ingress-nginx-controller" and .namespace == "ingress-nginx"
    and (.uid | type == "string" and length > 0)
    and (.deletionTimestamp | optional("string"))
    and (.annotations | optional("object") and all(.[]?; type == "string")))
  and (.spec | type == "object"
    and (.type | optional("string")) and (.externalTrafficPolicy | optional("string"))
    and (.clusterIP | optional("string"))
    and (.ports | optional("array") and all(.[]?; type == "object"
      and (.name | optional("string")) and (.port | type == "number") and (.protocol | optional("string")))))
  and (.status | optional("object") and (.loadBalancer | optional("object")
    and (.ingress | optional("array") and all(.[]?; type == "object"
      and (.ip | optional("string")) and (.hostname | optional("string"))))));

def matches_policy:
  .metadata.deletionTimestamp == null
  and .metadata.annotations["meta.helm.sh/release-name"] == "ingress-nginx"
  and .metadata.annotations["meta.helm.sh/release-namespace"] == "ingress-nginx"
  and .metadata.annotations["service.beta.kubernetes.io/do-loadbalancer-name"] == "chase-sets-staging-doks-ingress"
  and .metadata.annotations["service.beta.kubernetes.io/do-loadbalancer-type"] == "REGIONAL_NETWORK"
  and .metadata.annotations["service.beta.kubernetes.io/do-loadbalancer-size-unit"] == "1"
  and .spec.type == "LoadBalancer"
  and .spec.externalTrafficPolicy == "Local"
  and ([.spec.ports[]? | {name, port, protocol}] | sort_by(.name)) == [
    {name: "http", port: 80, protocol: "TCP"}, {name: "https", port: 443, protocol: "TCP"}
  ]
  and (.spec.clusterIP | type == "string" and length > 0 and . != "None")
  and (.status.loadBalancer.ingress | length == 1)
  and (.status.loadBalancer.ingress[0].ip | type == "string" and test("^[0-9]{1,3}(\\.[0-9]{1,3}){3}$"));

select(length == 1) | .[0] | select(service_shape)
| if matches_policy then
    {uid: .metadata.uid, clusterIP: .spec.clusterIP, loadBalancerIPv4: .status.loadBalancer.ingress[0].ip}
  elif $ARGS.named.allowDrift == true then
    {result: "drifted"}
  else empty end
