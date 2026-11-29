import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { disposableSuggestionLogin, imageProbeArgs } from "./native-suggestion-probe.test-support";

const image = "sha256:" + "a".repeat(64);
const container = "discovery-suggestion-parity-" + "b".repeat(32);
const root = "/tmp/discovery-native-reader-Abc123";
const ca = root + "/digitalocean-managed-postgres-ca.pem";

describe("packaged Discovery suggestion parity", () => {
  it("constructs the fixed loopback login and image mount from the generated fixture CA", () => {
    const login = {
      port: 54321,
      database: "cursor_pagination_discovery_01234567",
      role: "suggest_reader_" + "c".repeat(32),
      password: "fixture-only",
    };
    const directory = resolve(root);
    const generated = disposableSuggestionLogin(directory, login);
    const expectedCa = join(directory, "digitalocean-managed-postgres-ca.pem");
    expect(generated.ca).toBe(expectedCa);
    expect(generated.url.protocol).toBe("postgresql:");
    expect(generated.url.host).toBe("localhost:54321");
    expect(generated.url.pathname).toBe(`/${login.database}`);
    expect(generated.url.username).toBe(login.role);
    expect(generated.url.search).toBe(
      `?sslmode=verify-full&uselibpqcompat=true&sslrootcert=${encodeURIComponent(expectedCa)}`,
    );
    if (process.platform === "linux") {
      expect(imageProbeArgs(image, container, generated.ca)).toContain(`type=bind,source=${ca},target=${ca},readonly`);
    }
    const invalidLogins = [{ port: 0 }, { port: 65536 }, { database: "postgres" }, { role: "admin" }, { password: "" }];
    for (const invalid of invalidLogins) {
      expect(() => disposableSuggestionLogin(directory, { ...login, ...invalid })).toThrow(
        /disposable native service target/,
      );
    }
    expect(() => disposableSuggestionLogin("relative", login)).toThrow(/disposable native service target/);
  });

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
