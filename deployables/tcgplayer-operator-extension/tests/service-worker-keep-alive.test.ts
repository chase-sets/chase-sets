import { afterEach, expect, it, vi } from "vitest";
import { createServiceWorkerKeepAlive, serviceWorkerKeepAliveIntervalMs } from "../src/service-worker-keep-alive";

afterEach(() => vi.useRealTimers());

it("pings inside the 30 second idle window until every holder releases", async () => {
  vi.useFakeTimers();
  expect(serviceWorkerKeepAliveIntervalMs).toBeLessThan(30_000);
  const ping = vi.fn(async () => ({}));
  const hold = createServiceWorkerKeepAlive(ping);
  const first = hold();
  const second = hold();
  await vi.advanceTimersByTimeAsync(serviceWorkerKeepAliveIntervalMs);
  expect(ping).toHaveBeenCalledTimes(1);
  first();
  first();
  await vi.advanceTimersByTimeAsync(serviceWorkerKeepAliveIntervalMs);
  expect(ping).toHaveBeenCalledTimes(2);
  second();
  await vi.advanceTimersByTimeAsync(serviceWorkerKeepAliveIntervalMs * 3);
  expect(ping).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps pinging when one ping fails", async () => {
  vi.useFakeTimers();
  const ping = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockImplementationOnce(() => {
      throw new Error("thrown");
    })
    .mockResolvedValue({});
  const release = createServiceWorkerKeepAlive(ping)();
  await vi.advanceTimersByTimeAsync(serviceWorkerKeepAliveIntervalMs * 3);
  expect(ping).toHaveBeenCalledTimes(3);
  release();
  expect(vi.getTimerCount()).toBe(0);
});
