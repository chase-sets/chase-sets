import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isSyntheticWaitlistEmail } from "../bounded-contexts/public-presence/features/waitlist/domain/synthetic-signup.ts";
import { getPlatformSmokeCliArgs } from "./platform-smoke-args.mjs";
import { resolveSyntheticWaitlistEmail } from "./platform-smoke-email.mjs";
import { createReadAfterWriteReceiptFromCommitReceipt, decodeCommitReceipt } from "./platform-smoke-freshness.mjs";
import { resolvePlatformSmokeUrls } from "./platform-smoke-url-config.mjs";

const platformSmokeSource = readFileSync(new URL("./platform-smoke.mjs", import.meta.url), "utf8");

describe("platform smoke CLI args", () => {
  it("uses positional URLs directly", () => {
    expect(getPlatformSmokeCliArgs(["node", "platform-smoke.mjs", "https://landing.test"])).toEqual([
      "https://landing.test",
    ]);
  });

  it("ignores a leading pnpm argument separator", () => {
    expect(
      getPlatformSmokeCliArgs(["node", "platform-smoke.mjs", "--", "https://landing.test", "https://admin.test"]),
    ).toEqual(["https://landing.test", "https://admin.test"]);
  });
});

describe("platform smoke synthetic waitlist email", () => {
  it("keeps an explicit waitlist email exact", () => {
    expect(
      resolveSyntheticWaitlistEmail({
        env: {
          SMOKE_WAITLIST_EMAIL: "ops+fixed@chasesets.com",
          SMOKE_EMAIL: "ops+smoke@chasesets.com",
          SMOKE_EMAIL_SUFFIX: "production-123",
        },
      }),
    ).toBe("ops+fixed@chasesets.com");
  });

  it("adds a safe run suffix to the base smoke email", () => {
    expect(
      resolveSyntheticWaitlistEmail({
        env: {
          SMOKE_EMAIL: "ops+smoke@chasesets.com",
          SMOKE_EMAIL_SUFFIX: "Production Main #42",
        },
      }),
    ).toBe("ops+smoke-production-main-42@chasesets.com");
  });

  it("uses GitHub run metadata when no explicit suffix is present", () => {
    expect(
      resolveSyntheticWaitlistEmail({
        env: {
          SMOKE_EMAIL: "ops@chasesets.com",
          GITHUB_RUN_ID: "28072494452",
          GITHUB_RUN_ATTEMPT: "2",
        },
      }),
    ).toBe("ops+gh-28072494452-2@chasesets.com");
  });

  it("keeps the stable default when no run metadata is present", () => {
    expect(resolveSyntheticWaitlistEmail()).toBe("ops+smoke@chasesets.com");
  });

  it("signs up only with addresses the waitlist leaves out of its counts and waves", () => {
    const workflows = new URL("../.github/workflows/", import.meta.url);
    const configured = readdirSync(workflows)
      .filter((name) => name.endsWith(".yml"))
      .flatMap((name) => [
        ...readFileSync(new URL(name, workflows), "utf8").matchAll(
          /^\s+(SMOKE_WAITLIST_EMAIL|SMOKE_EMAIL): (\S.*)$/gmu,
        ),
      ])
      .map(([, key, value]) => ({ [key]: value.replaceAll(/\$\{\{[^}]*\}\}/gu, "28072494452").trim() }));
    // Without the workflows' own values this would only prove the default.
    expect(configured.some((env) => env.SMOKE_EMAIL)).toBe(true);
    expect(configured.some((env) => env.SMOKE_WAITLIST_EMAIL)).toBe(true);

    for (const base of [{}, { SMOKE_EMAIL: "ops@chasesets.com", SMOKE_EMAIL_SUFFIX: "x" }, ...configured]) {
      for (const run of [{}, { GITHUB_RUN_ID: "28072494452", GITHUB_RUN_ATTEMPT: "2" }]) {
        const email = resolveSyntheticWaitlistEmail({ env: { ...base, ...run } });
        expect([email, isSyntheticWaitlistEmail(email)]).toEqual([email, true]);
      }
    }
  });
});

describe("platform smoke URL resolution", () => {
  it("does not use sandbox-only optional URLs when explicit target URLs are passed", () => {
    expect(
      resolvePlatformSmokeUrls({
        cliArgs: ["https://landing.test", "https://admin.test"],
        env: {},
        sandboxEnv: {
          MARKETPLACE_WEB_URL: "http://localhost:10053",
          LEGACY_PUBLIC_URL: "http://localhost:10054",
        },
      }),
    ).toEqual({
      landingUrl: "https://landing.test",
      adminUrl: "https://admin.test",
      marketplaceUrl: "",
      marketplaceRootUrl: "",
      redirectUrl: "",
    });
  });

  it("uses sandbox URLs for local smoke when no explicit target is passed", () => {
    expect(
      resolvePlatformSmokeUrls({
        cliArgs: [],
        env: {},
        sandboxEnv: {
          LANDING_WEB_URL: "http://localhost:10054",
          ADMIN_WEB_URL: "http://localhost:10052",
          MARKETPLACE_WEB_URL: "http://localhost:10053",
        },
      }),
    ).toEqual({
      landingUrl: "http://localhost:10054",
      adminUrl: "http://localhost:10052",
      marketplaceUrl: "http://localhost:10053",
      marketplaceRootUrl: "",
      redirectUrl: "",
    });
  });

  it("uses the explicit marketplace root URL for staging root smoke", () => {
    expect(
      resolvePlatformSmokeUrls({
        cliArgs: ["https://landing.test", "https://admin.test", "https://marketplace.test", "https://legacy.test"],
        env: {
          MARKETPLACE_ROOT_WEB_URL: "https://staging.test",
        },
        sandboxEnv: {},
      }),
    ).toEqual({
      landingUrl: "https://landing.test",
      adminUrl: "https://admin.test",
      marketplaceUrl: "https://marketplace.test",
      marketplaceRootUrl: "https://staging.test",
      redirectUrl: "https://legacy.test",
    });
  });
});

describe("platform smoke waitlist freshness", () => {
  it("converts the waitlist commit receipt into a read-after-write receipt", () => {
    const commitReceipt = encodeURIComponent(
      JSON.stringify([
        {
          sourceContextName: "public-presence",
          maxGlobalPosition: "42",
          eventIds: ["evt_waitlist"],
        },
      ]),
    );

    expect(decodeCommitReceipt(commitReceipt)).toEqual([
      {
        sourceContextName: "public-presence",
        maxGlobalPosition: "42",
        eventIds: ["evt_waitlist"],
      },
    ]);
    expect(JSON.parse(decodeURIComponent(createReadAfterWriteReceiptFromCommitReceipt(commitReceipt, 1234)))).toEqual({
      observedAtMs: 1234,
      sources: [
        {
          sourceContextName: "public-presence",
          maxGlobalPosition: "42",
          eventIds: ["evt_waitlist"],
        },
      ],
    });
  });

  it("forwards the converted waitlist write receipt to the admin projection read", () => {
    expect(platformSmokeSource).toContain("waitlistSignupResponse.headers.get(commitReceiptHeader)");
    expect(platformSmokeSource).toContain("createReadAfterWriteReceiptFromCommitReceipt(waitlistCommitReceipt)");
    expect(platformSmokeSource).toContain("[readAfterWriteHeader]: waitlistReadAfterWriteReceipt");
    expect(platformSmokeSource).toContain('[readTargetContextHeader]: "public-presence"');
  });

  it("goes on without a receipt only when the address was on the waitlist already", () => {
    expect(platformSmokeSource).toContain('!waitlistCommitReceipt && waitlistSignupStatus !== "already-joined"');
    expect(platformSmokeSource).toContain(
      "waitlistCommitReceipt && !createReadAfterWriteReceiptFromCommitReceipt(waitlistCommitReceipt)",
    );
  });

  it("can intentionally skip landing-only smoke checks", () => {
    expect(platformSmokeSource).toContain('const requireLanding = readBooleanEnv("SMOKE_REQUIRE_LANDING", true)');
    expect(platformSmokeSource).toContain("Skipping landing smoke; SMOKE_REQUIRE_LANDING is not true.");
    expect(platformSmokeSource).toContain("Skipping waitlist smoke; landing smoke is disabled.");
  });
});
