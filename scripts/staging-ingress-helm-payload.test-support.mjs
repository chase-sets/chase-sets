import { gzipSync } from "node:zlib";

export function helmReleaseSecret(revision, manifest, { status = "deployed", patch = {} } = {}) {
  const name = "ingress-nginx";
  const release = {
    name,
    namespace: name,
    version: revision,
    info: { status },
    manifest,
    chart: { metadata: { name, version: "4.15.1" }, values: {} },
    config: { controller: { replicaCount: 1 } },
    hooks: [{ name: "admission", events: ["pre-rollback"], manifest: "hook fixture" }],
    ...patch,
  };
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "helm.sh/release.v1",
    metadata: {
      name: `sh.helm.release.v1.${name}.v${revision}`,
      namespace: name,
      labels: { name, owner: "helm", status, version: String(revision) },
    },
    data: { release: Buffer.from(gzipSync(JSON.stringify(release)).toString("base64")).toString("base64") },
  };
}
