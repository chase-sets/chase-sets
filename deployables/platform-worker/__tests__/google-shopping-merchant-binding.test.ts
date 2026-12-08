import { afterEach, expect, it, vi } from "vitest";
import * as merchant from "@chase-sets/google-merchant";
import { createGoogleShoppingMerchantClient } from "../src/google-shopping-merchant-binding";

const config = {
  syncEnabled: true,
  dryRun: false,
  merchantAccountId: "synthetic-account",
  apiDataSourceId: "synthetic-source",
  targetCountry: "US",
  contentLanguage: "en",
  feedLabel: "synthetic-label",
  credentialSecretName: "SYNTHETIC_MERCHANT_BINDING_TEST_VALUE",
  productionSyncApprovalReference: "synthetic-approval",
} as const satisfies merchant.GoogleMerchantConfig;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("passes the existing Merchant client options and resolves only the named value at token use", async () => {
  const token = vi
    .spyOn(merchant, "createGoogleMerchantServiceAccountAccessTokenProvider")
    .mockImplementation(({ credentialSecretName, secretResolver }) => async () => {
      if (!secretResolver) throw new Error("Expected a lazy value resolver.");
      return String(secretResolver(credentialSecretName));
    });
  const client = vi.spyOn(merchant, "createGoogleMerchantApiClient").mockReturnValue({} as never);
  vi.stubEnv(config.credentialSecretName, undefined);
  createGoogleShoppingMerchantClient(config, "live", logger);
  const [{ accessTokenProvider }] = client.mock.calls[0]!;
  expect(token).toHaveBeenCalledExactlyOnceWith({
    credentialSecretName: config.credentialSecretName,
    secretResolver: expect.any(Function),
  });
  expect(client).toHaveBeenCalledExactlyOnceWith({ config, accessTokenProvider, logger });
  vi.stubEnv(config.credentialSecretName, "synthetic-value-set-after-construction");
  await expect(accessTokenProvider()).resolves.toBe("synthetic-value-set-after-construction");
});

it("keeps dry-run, disabled sync, and refused live mode out of the token provider", async () => {
  const token = vi.spyOn(merchant, "createGoogleMerchantServiceAccountAccessTokenProvider").mockImplementation(() => {
    throw new Error("Unexpected credential provider construction.");
  });
  const client = vi.spyOn(merchant, "createGoogleMerchantApiClient").mockReturnValue({} as never);
  createGoogleShoppingMerchantClient(config, "dry-run", logger);
  expect(client.mock.calls[0]?.[0].config).toEqual({ ...config, dryRun: true });
  await expect(client.mock.calls[0]![0].accessTokenProvider()).rejects.toThrow("not required in dry-run mode");
  const disabled = { syncEnabled: false, dryRun: false } as const;
  createGoogleShoppingMerchantClient(disabled, "live", logger);
  expect(client.mock.calls[1]?.[0].config).toBe(disabled);
  expect(() => createGoogleShoppingMerchantClient({ ...config, dryRun: true }, "live", logger)).toThrow(
    "Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true.",
  );
  expect(client).toHaveBeenCalledTimes(2);
  expect(token).not.toHaveBeenCalled();
});
