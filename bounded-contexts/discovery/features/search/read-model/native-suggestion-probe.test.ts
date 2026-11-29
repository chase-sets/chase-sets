import { describe, expect, it } from "vitest";
import { imageProbeArgs } from "./native-suggestion-probe.test-support";

const image = "sha256:" + "a".repeat(64);
const container = "discovery-suggestion-parity-" + "b".repeat(32);
const root = "/tmp/discovery-native-reader-Abc123";
const ca = root + "/digitalocean-managed-postgres-ca.pem";

describe("packaged Discovery suggestion parity", () => {
  it("runs only the local artifact with its default entrypoint and explicit loopback inputs", () => {
    expect(imageProbeArgs(image, container, ca)).toEqual([
      "--host",
      "unix:///var/run/docker.sock",
      "run",
      "--pull=never",
      "--rm",
      "--name",
      container,
      "--network=host",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--mount",
      `type=bind,source=${ca},target=${ca},readonly`,
      "--env",
      "DISCOVERY_SUGGESTION_DATABASE_URL",
      "--env",
      "RUNNER_TEMP",
      "--env",
      "GITHUB_ACTIONS",
      "--env",
      "HOST",
      "--env",
      "PORT",
      image,
    ]);
  });

  it("refuses mutable image names, ambiguous mounts, and non-fixture resources", () => {
    expect(() => imageProbeArgs("discovery:latest", container, ca)).toThrow(/exact local Discovery image ID/);
    expect(() => imageProbeArgs(image, "other-container", ca)).toThrow(/fixture container name/);
    for (const path of [
      "relative" + ca,
      "/etc/ssl/certs/ca-certificates.crt",
      root + "/server.key",
      root + ",rw/digitalocean-managed-postgres-ca.pem",
    ]) {
      expect(() => imageProbeArgs(image, container, path)).toThrow(/fixture CA path/);
    }
  });
});
