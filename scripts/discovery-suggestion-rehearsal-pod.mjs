import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const component = "discovery-suggestion-corten";
const release = "discovery-suggestion-proof";
const digestPattern = /^sha256:[a-f0-9]{64}$/;

export function discoverySuggestionRehearsalPod(pods, { image, manifestDigest, caSha256 }) {
  const imageMatch = /^(?<repository>[a-z0-9./-]+\/chase-sets-corten-discovery-api)@sha256:[a-f0-9]{64}$/.exec(image);
  if (!imageMatch || !digestPattern.test(manifestDigest) || !/^[a-f0-9]{64}$/.test(caSha256)) {
    throw new Error("Expected the approved image reference, platform manifest digest and CA checksum.");
  }
  if (!Array.isArray(pods?.items) || pods.items.length !== 1) {
    throw new Error("Expected exactly one selected rehearsal pod; wait for the old pod to disappear.");
  }

  const pod = pods.items[0];
  const metadata = pod?.metadata;
  const [container] = pod?.spec?.containers ?? [];
  const [status] = pod?.status?.containerStatuses ?? [];
  const imageID = status?.imageID;
  const expectedImageID = `${imageMatch.groups.repository}@${manifestDigest}`;
  if (
    metadata?.namespace !== "chase-sets-platform" ||
    metadata.labels?.["app.kubernetes.io/instance"] !== release ||
    metadata.labels?.["app.kubernetes.io/component"] !== component ||
    typeof metadata.name !== "string" ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(metadata.name) ||
    typeof metadata.uid !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(metadata.uid) ||
    metadata.deletionTimestamp != null ||
    metadata.annotations?.["chase-sets.com/managed-postgres-ca-sha256"] !== caSha256 ||
    pod.status?.phase !== "Running" ||
    !pod.status.conditions?.some(({ type, status }) => type === "Ready" && status === "True") ||
    pod.spec?.containers?.length !== 1 ||
    container?.name !== component ||
    container.image !== image ||
    pod.status.containerStatuses?.length !== 1 ||
    status?.name !== component ||
    status.ready !== true ||
    typeof status.state?.running?.startedAt !== "string" ||
    typeof status.containerID !== "string" ||
    !/^[a-z0-9-]+:\/\/[a-f0-9]{64}$/.test(status.containerID) ||
    !Number.isSafeInteger(status.restartCount) ||
    status.restartCount < 0 ||
    (imageID !== expectedImageID && imageID !== `docker-pullable://${expectedImageID}`)
  ) {
    throw new Error("The selected rehearsal pod does not match the approved running image and CA checksum.");
  }

  return {
    podName: metadata.name,
    podUID: metadata.uid,
    imageID,
    containerID: status.containerID,
    restartCount: status.restartCount,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      options: {
        image: { type: "string" },
        "platform-manifest-digest": { type: "string" },
        "ca-sha256": { type: "string" },
      },
    });
    const receipt = discoverySuggestionRehearsalPod(JSON.parse(readFileSync(0, "utf8")), {
      image: values.image,
      manifestDigest: values["platform-manifest-digest"],
      caSha256: values["ca-sha256"],
    });
    console.log(JSON.stringify(receipt));
  } catch {
    console.error("Discovery rehearsal pod readback refused. Check the JSON and the exact approved image and CA.");
    process.exitCode = 1;
  }
}
