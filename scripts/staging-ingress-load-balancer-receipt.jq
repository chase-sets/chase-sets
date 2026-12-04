def optional($expected): . == null or type == $expected;
def port_number: type == "number" and floor == . and . >= 1 and . <= 65535;
def port_name: type == "string" and test("^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?\\z") and test("[a-z]");
def target_port: port_number or port_name;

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
      and (.name | optional("string")) and (.port | port_number) and (.protocol | optional("string"))
      and (.targetPort | target_port) and (.nodePort == null or (.nodePort | port_number))
      and (.appProtocol | optional("string"))))
    and (.healthCheckNodePort == null or (.healthCheckNodePort | port_number))
    and ((has("publishNotReadyAddresses") | not) or (.publishNotReadyAddresses | type == "boolean"))
    and (.internalTrafficPolicy == null or .internalTrafficPolicy == "Cluster" or .internalTrafficPolicy == "Local")
    and (.sessionAffinity == null or .sessionAffinity == "None" or .sessionAffinity == "ClientIP")
    and (.sessionAffinityConfig | optional("object"))
    and (.allocateLoadBalancerNodePorts | optional("boolean"))
    and (.loadBalancerClass | optional("string"))
    and (.loadBalancerSourceRanges | optional("array") and all(.[]?; type == "string"))
    and (.externalIPs | optional("array") and all(.[]?; type == "string"))
    and (.clusterIPs | optional("array") and all(.[]?; type == "string"))
    and (.ipFamilies | optional("array") and all(.[]?; . == "IPv4" or . == "IPv6"))
    and (.ipFamilyPolicy | optional("string"))
    and (.trafficDistribution | optional("string")))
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
    {
      uid: .metadata.uid, clusterIP: .spec.clusterIP, loadBalancerIPv4: .status.loadBalancer.ingress[0].ip,
      routing: (.spec | {
        ports: (.ports | map({name, port, protocol, targetPort, nodePort, appProtocol}) | sort_by(.name)),
        clusterIPs: (.clusterIPs // [.clusterIP]), ipFamilies, ipFamilyPolicy, healthCheckNodePort,
        publishNotReadyAddresses: (.publishNotReadyAddresses // false),
        internalTrafficPolicy: (.internalTrafficPolicy // "Cluster"), trafficDistribution,
        sessionAffinity: (.sessionAffinity // "None"), sessionAffinityConfig,
        allocateLoadBalancerNodePorts: (if .allocateLoadBalancerNodePorts == null then true else .allocateLoadBalancerNodePorts end),
        loadBalancerClass, loadBalancerSourceRanges: ((.loadBalancerSourceRanges // []) | sort),
        externalIPs: ((.externalIPs // []) | sort)
      })
    }
  elif $ARGS.named.allowDrift == true then
    {result: "drifted"}
  else empty end
