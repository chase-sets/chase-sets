import { expect, it } from "vitest";
import { startTlsProxy } from "./managed-postgres-tls.test-support";

it("refuses a non-loopback backend before loading the test certificate or opening a socket", async () => {
  await expect(startTlsProxy({ cert: "", key: "" }, { host: "not-loopback.invalid", port: 5432 })).rejects.toThrow(
    "The TLS fixture requires a loopback PostgreSQL backend.",
  );
});
