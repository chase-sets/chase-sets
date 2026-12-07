import { readFileSync } from "node:fs";
import type { module as authModule } from "@chase-sets/auth";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (registry, hostName, options) =>
      actual.createApiHost(
        // Public Presence is required in every current profile. Simulate an unmounted context only for fallback.
        options.pools["public-presence"]
          ? registry
          : registry.filter((entry) => entry.contextName !== "public-presence"),
        hostName,
        options,
      ),
  } satisfies typeof actual;
});

type AuthServices = ReturnType<typeof authModule.createServices>;
type RegistrationAdmission = AuthServices["registrationAdmission"];

function configuredAdmission() {
  return {
    mode: "open",
    disposableEmailMode: "enforce",
    disposableEmailDomains: ["synthetic-disposable.example"],
    screeningObserver: { record: vi.fn() },
    findAdmittedWaitlistSignupByEmail: vi.fn<NonNullable<RegistrationAdmission["findAdmittedWaitlistSignupByEmail"]>>(
      async () => ({
        signup_id: "synthetic-configured-signup",
        beta_invitation_id: "synthetic-configured-invitation",
        admitted_wave: 2,
      }),
    ),
  } satisfies RegistrationAdmission;
}

function compose(mounted: boolean, registrationAdmission?: RegistrationAdmission) {
  const runtimeProfile = "landing";
  const publicPresenceQuery = vi.fn<PgTransactionalPool["query"]>(async () => ({ rows: [] }));
  const unexpectedDbCall = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected registration admission database call.");
  });
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile)
      .filter((name) => mounted || name !== "public-presence")
      .map((name) => [
        name,
        { query: name === "public-presence" ? publicPresenceQuery : unexpectedDbCall, connect: unexpectedDbCall },
      ]),
  );
  const runtime = createPlatformApiHost({
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      ...(registrationAdmission ? { registrationAdmission } : {}),
    },
  });
  expect(runtime.mountedContexts.some((entry) => entry.contextName === "public-presence")).toBe(mounted);
  expect(publicPresenceQuery).not.toHaveBeenCalled();
  expect(unexpectedDbCall).not.toHaveBeenCalled();
  const auth = runtime.services.auth as AuthServices;
  return { admission: auth.registrationAdmission, publicPresenceQuery, unexpectedDbCall };
}

describe("Registration admission host capability", () => {
  it.each([true, false])("lazily queries only the mounted Public Presence pool (configured=%s)", async (hasConfig) => {
    const config = hasConfig ? configuredAdmission() : undefined;
    const { admission, publicPresenceQuery, unexpectedDbCall } = compose(true, config);
    if (config) {
      expect(admission).toMatchObject({
        mode: config.mode,
        disposableEmailMode: config.disposableEmailMode,
        disposableEmailDomains: expect.arrayContaining(config.disposableEmailDomains),
      });
      expect(admission.screeningObserver).toBe(config.screeningObserver);
      expect(config.findAdmittedWaitlistSignupByEmail).not.toHaveBeenCalled();
    }

    const row = { signup_id: "synthetic-signup", beta_invitation_id: "synthetic-invitation", admitted_wave: 1 };
    publicPresenceQuery.mockResolvedValueOnce({ rows: [row] });
    const lookup = admission.findAdmittedWaitlistSignupByEmail;
    expect(lookup).toBeTypeOf("function");
    await expect(lookup?.("Mixed.Case+tag@example.test")).resolves.toBe(row);
    await expect(lookup?.("missing@example.test")).resolves.toBeNull();
    const sql = `SELECT signup_id, beta_invitation_id, admitted_wave
     FROM public_presence_waitlist_signups
     WHERE LOWER(email) = LOWER($1)
       AND admitted_wave IS NOT NULL
       AND beta_invitation_id IS NOT NULL
     LIMIT 1`;
    expect(publicPresenceQuery.mock.calls).toEqual([
      [sql, ["Mixed.Case+tag@example.test"]],
      [sql, ["missing@example.test"]],
    ]);
    expect(unexpectedDbCall).not.toHaveBeenCalled();
    if (config) expect(config.findAdmittedWaitlistSignupByEmail).not.toHaveBeenCalled();
  });

  it("preserves the configured lookup and other properties without a Public Presence pool", async () => {
    const config = configuredAdmission();
    const { admission, publicPresenceQuery, unexpectedDbCall } = compose(false, config);
    expect(admission).toMatchObject({
      ...config,
      disposableEmailDomains: expect.arrayContaining(config.disposableEmailDomains),
    });
    expect(admission.findAdmittedWaitlistSignupByEmail).toBe(config.findAdmittedWaitlistSignupByEmail);
    expect(admission.screeningObserver).toBe(config.screeningObserver);
    expect(config.findAdmittedWaitlistSignupByEmail).not.toHaveBeenCalled();
    await expect(admission.findAdmittedWaitlistSignupByEmail?.("synthetic@example.test")).resolves.toEqual({
      signup_id: "synthetic-configured-signup",
      beta_invitation_id: "synthetic-configured-invitation",
      admitted_wave: 2,
    });
    expect(config.findAdmittedWaitlistSignupByEmail).toHaveBeenCalledExactlyOnceWith("synthetic@example.test");
    expect(publicPresenceQuery).not.toHaveBeenCalled();
    expect(unexpectedDbCall).not.toHaveBeenCalled();
  });

  it("leaves the lookup absent when neither a pool nor a configured lookup exists", () => {
    expect(compose(false).admission.findAdmittedWaitlistSignupByEmail).toBeUndefined();
  });

  it("takes the admission port and waitlist lookup from their owning server exports", () => {
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(source).toMatch(
      /import \{[^}]*\bcreateRegistrationAdmissionHostPort\b[^}]*\} from "@chase-sets\/auth\/server";/,
    );
    expect(source).toContain("const registrationAdmission = createRegistrationAdmissionHostPort(");
    expect(source).toMatch(
      /import \{[^}]*\bcreateAdmittedWaitlistSignupLookup\b[^}]*\} from "@chase-sets\/public-presence\/server";/,
    );
    expect(source).toContain("createAdmittedWaitlistSignupLookup(publicPresencePool)");
    expect(source).not.toContain("findAdmittedWaitlistSignupByEmail");
  });
});
