import { getResponseMetadata } from "@chase-sets/http/responses";
import { expect, it, vi } from "vitest";
import { createInventoryApiClient, InventoryApiError } from "../../../client";

it("preserves the recovered item wire contract through the Inventory facade", async () => {
  const id = "return%2F42%20%2B";
  const list = { items: [], total: 0, count: 0 };
  const detail = { recovered_item_id: "return/42 +", status: "quarantined", audit: [], values: [] };
  const metrics = { total_count: 1, gross_value: "0.00" };
  const action = { intent: "inspect", conditionGrade: "near-mint", evidenceReferences: ["fixture/photo"] };
  const receipt = { recoveredItemId: detail.recovered_item_id, version: 2, status: "inspection-complete" };
  const error = { error: { code: "not_found", message: "Recovered item not found." } };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json(detail))
    .mockResolvedValueOnce(Response.json(metrics))
    .mockResolvedValueOnce(
      Response.json(receipt, {
        headers: { "Chase-Sets-Consistency": "eventual", "Chase-Sets-Commit-Position": "42" },
      }),
    )
    .mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json(error, { status: 404 }));
  const headers = vi.fn(() => ({ "X-Fixture-Header": "fixture" }));
  const api = createInventoryApiClient({ fetch, headers, mutationAttemptId: "fixture-attempt" });

  await expect(api.listRecoveredItems("status=ready+%26+waiting&limit=10&limit=25")).resolves.toEqual(list);
  await expect(api.getRecoveredItem(id)).resolves.toEqual(detail);
  await expect(api.getRecoveredItemMetrics()).resolves.toEqual(metrics);
  const result = await api.executeRecoveredItemAction(id, action);
  expect(result).toEqual(receipt);
  expect(getResponseMetadata(result)).toEqual({
    consistency: { mode: "eventual", commitPosition: "42", commitEventIds: [], commitPositions: [] },
  });
  await expect(api.listRecoveredItems()).resolves.toEqual(list);
  const rejection = api.getRecoveredItem(id);
  await expect(rejection).rejects.toBeInstanceOf(InventoryApiError);
  await expect(rejection).rejects.toMatchObject({ status: 404, body: error, message: error.error.message });

  const path = "/api/inventory/recovered-items";
  const detailPath = `${path}/return%2F42%20%2B`;
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
    [`${path}?status=ready+%26+waiting&limit=25`, "GET", undefined],
    [detailPath, "GET", undefined],
    [`${path}/metrics`, "GET", undefined],
    [`${detailPath}/actions`, "POST", JSON.stringify(action)],
    [path, "GET", undefined],
    [detailPath, "GET", undefined],
  ]);
  expect(headers).toHaveBeenCalledOnce();
  for (const [, init] of fetch.mock.calls) {
    expect(init?.credentials).toBe("include");
    const requestHeaders = new Headers(init?.headers);
    const isAction = init?.method === "POST";
    expect(requestHeaders.get("X-Fixture-Header")).toBe("fixture");
    expect(requestHeaders.get("Content-Type")).toBe(isAction ? "application/json" : null);
    expect(requestHeaders.get("Inventory-Mutation-Attempt")).toBe(isAction ? "fixture-attempt" : null);
  }
});
