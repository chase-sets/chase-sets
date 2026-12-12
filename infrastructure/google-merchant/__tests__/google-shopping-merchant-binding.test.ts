import { afterEach, expect, it, vi } from "vitest";
import * as auth from "../auth";
import { createGoogleShoppingMerchantClient, type GoogleMerchantConfig } from "../index";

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
} as const satisfies GoogleMerchantConfig;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses the configured Merchant client and resolves only the named value at token use", async () => {
  const logger = { info: vi.fn() };
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  let value: string | undefined;
  const secretResolver = vi.fn(() => value);
  const token = vi
    .spyOn(auth, "createGoogleMerchantServiceAccountAccessTokenProvider")
    .mockImplementation(({ credentialSecretName, secretResolver }) => async () => {
      if (!secretResolver) throw new Error("Expected a lazy value resolver.");
      return String(secretResolver(credentialSecretName));
    });
  const client = createGoogleShoppingMerchantClient(config, "live", logger, secretResolver);
  expect(token).toHaveBeenCalledExactlyOnceWith({
    credentialSecretName: config.credentialSecretName,
    secretResolver,
  });
  expect(secretResolver).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();

  value = "synthetic-value-set-after-construction";
  await expect(client.deleteProductInput("synthetic-offer")).resolves.toMatchObject({ status: "success", attempts: 1 });
  expect(secretResolver).toHaveBeenCalledExactlyOnceWith(config.credentialSecretName);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [request, options] = fetchMock.mock.calls[0]!;
  const url = new URL(String(request));
  expect(url.origin).toBe("https://merchantapi.googleapis.com");
  expect(url.pathname).toMatch(/^\/products\/v1\/accounts\/synthetic-account\/productInputs\/[^/]+$/);
  expect(url.searchParams.get("dataSource")).toBe("accounts/synthetic-account/dataSources/synthetic-source");
  expect(options).toMatchObject({ method: "DELETE", headers: { authorization: `Bearer ${value}` } });
  expect(logger.info).toHaveBeenCalledExactlyOnceWith("Google Merchant API request completed.", expect.any(Object));
});

it("keeps dry-run, disabled sync, and refused live mode out of the token provider", async () => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const fetchMock = vi.fn<typeof fetch>();
  const secretResolver = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const token = vi.spyOn(auth, "createGoogleMerchantServiceAccountAccessTokenProvider").mockImplementation(() => {
    throw new Error("Unexpected credential provider construction.");
  });
  const dryRunClient = createGoogleShoppingMerchantClient(config, "dry-run", logger, secretResolver);
  await expect(dryRunClient.deleteProductInput("synthetic-offer")).resolves.toMatchObject({
    status: "dry-run",
    attempts: 0,
  });
  expect(logger.info).toHaveBeenCalledExactlyOnceWith(
    "Google Merchant API dry-run request prepared.",
    expect.any(Object),
  );
  expect(config.dryRun).toBe(false);
  const disabled = { syncEnabled: false, dryRun: false } as const;
  const disabledClient = createGoogleShoppingMerchantClient(disabled, "live", logger, secretResolver);
  await expect(disabledClient.deleteProductInput("synthetic-offer")).resolves.toMatchObject({
    status: "permanent-failure",
    attempts: 0,
    error: { code: "google_merchant_sync_disabled" },
  });
  expect(() => createGoogleShoppingMerchantClient({ ...config, dryRun: true }, "live", logger, secretResolver)).toThrow(
    "Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true.",
  );
  expect(token).not.toHaveBeenCalled();
  expect(secretResolver).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fails closed when the live credential is missing", async () => {
  const fetchMock = vi.fn<typeof fetch>();
  const secretResolver = vi.fn(() => undefined);
  vi.stubGlobal("fetch", fetchMock);
  const client = createGoogleShoppingMerchantClient(config, "live", undefined, secretResolver);
  expect(secretResolver).not.toHaveBeenCalled();
  await expect(client.deleteProductInput("synthetic-offer")).rejects.toThrow(
    "Google Merchant credential secret is not available.",
  );
  expect(secretResolver).toHaveBeenCalledExactlyOnceWith(config.credentialSecretName);
  expect(fetchMock).not.toHaveBeenCalled();
});
