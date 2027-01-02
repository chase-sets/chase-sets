import { afterEach, expect, it, vi } from "vitest";
import { harness, input } from "./market-observation-fixture";

afterEach(() => vi.restoreAllMocks());
it("keeps hostile Cookie, TCGAuthTicket, bearer and seller-name markers out of responses and logs", async () => {
  const h = harness();
  const logs: unknown[] = [];
  for (const key of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, key).mockImplementation((...args) => {
      logs.push(args);
    });
  const markers = [
    "Cookie: hostile-cookie",
    "TCGAuthTicket=hostile-ticket",
    "Bearer hostile-bearer",
    '"sellerName":"hostile-seller-name"',
  ];
  const responses: string[] = [];
  const headers = {
    cookie: markers[1]!,
    "x-forwarded-authorization": markers[2]!,
    "x-seller-name": "hostile-seller-name",
  };
  responses.push(await (await h.routes.current(input(undefined, "GET", headers))).text());
  h.currentRequest.mockRejectedValue(new Error(markers.join(" ")));
  responses.push(await (await h.routes.current(input(undefined, "GET", headers))).text());
  const evidence = JSON.stringify({ responses, logs });
  for (const marker of [...markers, "hostile-cookie", "hostile-ticket", "hostile-bearer", "hostile-seller-name"])
    expect(evidence).not.toContain(marker);
});
