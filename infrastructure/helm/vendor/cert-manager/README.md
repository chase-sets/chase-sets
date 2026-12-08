# Pinned cert-manager chart

This is the unchanged [Jetstack cert-manager v1.16.2 archive](https://charts.jetstack.io/charts/cert-manager-v1.16.2.tgz).
The corresponding [upstream release](https://github.com/cert-manager/cert-manager/releases/tag/v1.16.2)
points at `33df0f22ab5753b942ce2deb36d7e452bc78e49d`. Its Apache 2.0 license is included here.

The [Jetstack repository index](https://charts.jetstack.io/index.yaml) and the
[official OCI manifest](https://quay.io/v2/jetstack/charts/cert-manager/manifests/v1.16.2)
agree on the 136,961-byte archive and SHA-256
`0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef`.
`helm verify` verified the accompanying provenance using the
[publisher's documented public key](https://cert-manager.io/docs/installation/helm/),
fingerprint `1020CF3C033D4F35BAE1C19E1226061C665DF13E`.

The manual production maintenance path checks the archive before invoking Helm.
This pin does not change the incumbent app or staging installer. A deliberate
update must replace the official archive, provenance, version and digest together.
