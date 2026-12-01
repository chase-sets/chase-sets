select(
  .metadata.name == "ingress-nginx-controller"
  and .metadata.namespace == "ingress-nginx"
  and .metadata.deletionTimestamp == null
  and (.metadata.uid | type == "string" and length > 0)
  and .metadata.annotations["meta.helm.sh/release-name"] == "ingress-nginx"
  and .metadata.annotations["meta.helm.sh/release-namespace"] == "ingress-nginx"
  and .metadata.annotations["service.beta.kubernetes.io/do-loadbalancer-name"] == "chase-sets-staging-doks-ingress"
  and .metadata.annotations["service.beta.kubernetes.io/do-loadbalancer-type"] == "REGIONAL_NETWORK"
  and .metadata.annotations["service.beta.kubernetes.io/do-loadbalancer-size-unit"] == "1"
  and .spec.type == "LoadBalancer"
  and .spec.externalTrafficPolicy == "Local"
  and ([.spec.ports[] | {name, port, protocol}] | sort_by(.name)) == [
    {name: "http", port: 80, protocol: "TCP"}, {name: "https", port: 443, protocol: "TCP"}
  ]
  and (.spec.clusterIP | type == "string" and length > 0 and . != "None")
  and (.status.loadBalancer.ingress | length == 1)
  and (.status.loadBalancer.ingress[0].ip | type == "string" and test("^[0-9]{1,3}(\\.[0-9]{1,3}){3}$"))
)
| {uid: .metadata.uid, clusterIP: .spec.clusterIP, loadBalancerIPv4: .status.loadBalancer.ingress[0].ip}
