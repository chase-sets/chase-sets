import { EventEmitter } from "node:events";
import { createServer, type ClientRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPinnedAgentWebhookSender,
  type AgentWebhookRequest,
  type AgentWebhookSendRequest,
} from "./agent-webhook-dispatcher";

const publicAddress = { address: "8.8.8.8", family: 4 };

function sendRequest(url: string, body = '{"type":"order.updated"}'): AgentWebhookSendRequest {
  return {
    url,
    headers: { "content-type": "application/json", "Agent-Webhook-Id": "ocl_1:evt_1:ord_1" },
    body,
  };
}

/** A transport that records what it was asked to do and answers with one status. No socket is opened. */
function fakeTransport(status: number | "hang" | "error" = 200) {
  const calls: { url: URL; options: Parameters<AgentWebhookRequest>[1]; body: Buffer; contacted: unknown[] }[] = [];
  const request = vi.fn<AgentWebhookRequest>((url, options, callback) => {
    const client = new EventEmitter() as ClientRequest;
    client.end = vi.fn((body?: unknown) => {
      const contacted: unknown[] = [];
      options.lookup?.(url.hostname, {}, (_error, address) => contacted.push(address));
      calls.push({ url, options, body: body as Buffer, contacted });
      if (status === "error") {
        queueMicrotask(() => client.emit("error", new Error("synthetic connection failure")));
      } else if (status === "hang") {
        options.signal?.addEventListener("abort", () => client.emit("error", new Error("synthetic abort")));
      } else {
        const response = Object.assign(new EventEmitter(), { statusCode: status, headers: {}, destroy: vi.fn() });
        queueMicrotask(() => callback(response as never));
      }
      return client;
    }) as never;
    return client;
  });
  return { request, calls };
}

describe("pinned agent webhook sender", () => {
  it("posts the signed body once, to the address it checked", async () => {
    const lookup = vi
      .fn()
      .mockResolvedValueOnce([publicAddress])
      .mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
    const { request, calls } = fakeTransport(202);
    const send = createPinnedAgentWebhookSender({ lookup, request });
    const body = '{"type":"order.updated","note":"caf\u00e9"}';

    await expect(send(sendRequest("https://agent.example:8443/hooks?tenant=1", body))).resolves.toEqual({
      status: 202,
    });

    expect(lookup).toHaveBeenCalledExactlyOnceWith("agent.example");
    expect(request).toHaveBeenCalledTimes(1);
    const [call] = calls;
    expect(call.url.href).toBe("https://agent.example:8443/hooks?tenant=1");
    expect(call.contacted).toEqual(["8.8.8.8"]);
    expect(call.options).toMatchObject({ method: "POST", agent: false, family: 4, servername: "agent.example" });
    expect(call.options.headers).toEqual({
      "content-type": "application/json",
      "Agent-Webhook-Id": "ocl_1:evt_1:ord_1",
      "content-length": String(Buffer.byteLength(body, "utf8")),
    });
    expect(call.body.toString("utf8")).toBe(body);
  });

  it.each([
    ["a private address", [{ address: "10.0.0.1", family: 4 }]],
    ["a loopback address", [{ address: "127.0.0.1", family: 4 }]],
    ["the link-local metadata address", [{ address: "169.254.169.254", family: 4 }]],
    ["a carrier-grade NAT address", [{ address: "100.64.0.1", family: 4 }]],
    ["an IPv6 loopback address", [{ address: "::1", family: 6 }]],
    ["an IPv6 link-local address", [{ address: "fe80::1", family: 6 }]],
    ["an IPv6 unique-local address", [{ address: "fd00::1", family: 6 }]],
    ["an IPv4-mapped private address", [{ address: "::ffff:10.0.0.1", family: 6 }]],
    ["a public address and a private one", [publicAddress, { address: "192.168.1.1", family: 4 }]],
    ["nothing", []],
  ])("sends nothing when the host resolves to %s", async (_name, addresses) => {
    const { request } = fakeTransport();
    const send = createPinnedAgentWebhookSender({ lookup: async () => addresses, request });

    await expect(send(sendRequest("https://agent.example/hooks"))).resolves.toEqual({
      refused: "destination",
      retry: true,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    "https://10.0.0.1/hooks",
    "https://10.0.0.1:8443/hooks",
    "https://127.0.0.1/hooks",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hooks",
    "https://[::1]/hooks",
    "https://[fe80::1]/hooks",
    "https://[::ffff:10.0.0.1]/hooks",
    "https://localhost/hooks",
    "http://localhost:4000/hooks",
    "http://agent.example/hooks",
    "https://user:secret@agent.example/hooks",
    "https://agent.example/hooks#fragment",
    "not a url",
  ])("sends nothing, and looks nothing up, for the stored callback %s", async (url) => {
    const lookup = vi.fn(async () => [publicAddress]);
    const { request } = fakeTransport();
    const send = createPinnedAgentWebhookSender({ lookup, request });

    await expect(send(sendRequest(url))).resolves.toEqual({ refused: "destination", retry: false });
    expect(lookup).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([301, 302, 307, 308])("returns a %i answer as its status and makes no second request", async (status) => {
    const { request } = fakeTransport(status);
    const send = createPinnedAgentWebhookSender({ lookup: async () => [publicAddress], request });

    await expect(send(sendRequest("https://agent.example/hooks"))).resolves.toEqual({ status });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("returns a 421 answer as its status and makes no second request", async () => {
    const { request } = fakeTransport(421);
    const send = createPinnedAgentWebhookSender({ lookup: async () => [publicAddress], request });

    await expect(send(sendRequest("https://agent.example/hooks"))).resolves.toEqual({ status: 421 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("delivers to a loopback callback only when loopback is allowed", async () => {
    const lookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    const { request, calls } = fakeTransport(204);

    await expect(
      createPinnedAgentWebhookSender({ lookup, request })(sendRequest("http://localhost:4000/hooks")),
    ).resolves.toEqual({ refused: "destination", retry: false });
    expect(request).not.toHaveBeenCalled();

    await expect(
      createPinnedAgentWebhookSender({ lookup, request, allowLoopback: true })(
        sendRequest("http://localhost:4000/hooks"),
      ),
    ).resolves.toEqual({ status: 204 });
    expect(calls[0].url.href).toBe("http://localhost:4000/hooks");
    expect(calls[0].contacted).toEqual(["127.0.0.1"]);
  });

  it("still refuses a private address when loopback is allowed", async () => {
    const { request } = fakeTransport();
    const send = createPinnedAgentWebhookSender({
      lookup: async () => [{ address: "10.0.0.1", family: 4 }],
      request,
      allowLoopback: true,
    });

    await expect(send(sendRequest("https://agent.example/hooks"))).resolves.toEqual({
      refused: "destination",
      retry: true,
    });
    await expect(send(sendRequest("http://10.0.0.1/hooks"))).resolves.toEqual({
      refused: "destination",
      retry: false,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("answers a failed lookup the same way as a refused address", async () => {
    const { request } = fakeTransport();
    const send = createPinnedAgentWebhookSender({
      lookup: async () => {
        throw new Error("synthetic lookup failure");
      },
      request,
    });

    await expect(send(sendRequest("https://agent.example/hooks"))).resolves.toEqual({
      refused: "destination",
      retry: true,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects when the transport fails", async () => {
    const { request } = fakeTransport("error");
    const send = createPinnedAgentWebhookSender({ lookup: async () => [publicAddress], request });

    await expect(send(sendRequest("https://agent.example/hooks"))).rejects.toThrow("synthetic connection failure");
  });

  it("stops waiting for a lookup after the timeout", async () => {
    const { request } = fakeTransport();
    const send = createPinnedAgentWebhookSender({ lookup: () => new Promise(() => undefined), request, timeoutMs: 20 });

    await expect(send(sendRequest("https://agent.example/hooks"))).resolves.toEqual({
      refused: "destination",
      retry: true,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts a request that gets no answer within the timeout", async () => {
    const { request, calls } = fakeTransport("hang");
    const send = createPinnedAgentWebhookSender({ lookup: async () => [publicAddress], request, timeoutMs: 20 });

    await expect(send(sendRequest("https://agent.example/hooks"))).rejects.toThrow("synthetic abort");
    expect(calls[0].options.signal?.aborted).toBe(true);
  });
});

describe("pinned agent webhook sender over a loopback receiver", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });

  async function receiver(status: number, headers: Record<string, string> = {}) {
    const seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(status, headers).end("ignored response body");
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { seen, port: (server.address() as AddressInfo).port };
  }

  const loopbackLookup = async () => [{ address: "127.0.0.1", family: 4 }];

  it("delivers the exact body and headers with the default transport", async () => {
    const { seen, port } = await receiver(204);
    const send = createPinnedAgentWebhookSender({ allowLoopback: true, lookup: loopbackLookup });
    const body = '{"type":"order.updated","note":"caf\u00e9"}';

    await expect(send(sendRequest(`http://localhost:${port}/hooks?tenant=1`, body))).resolves.toEqual({
      status: 204,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/hooks?tenant=1", body });
    expect(seen[0].headers).toMatchObject({
      host: `localhost:${port}`,
      "content-type": "application/json",
      "agent-webhook-id": "ocl_1:evt_1:ord_1",
      "content-length": String(Buffer.byteLength(body, "utf8")),
    });
  });

  it("does not follow a redirect", async () => {
    const target = await receiver(200);
    const redirecting = await receiver(307, { location: `http://127.0.0.1:${target.port}/elsewhere` });
    const send = createPinnedAgentWebhookSender({ allowLoopback: true, lookup: loopbackLookup });

    await expect(send(sendRequest(`http://127.0.0.1:${redirecting.port}/hooks`))).resolves.toEqual({ status: 307 });

    expect(redirecting.seen).toHaveLength(1);
    expect(target.seen).toHaveLength(0);
  });

  it("sends the request once when the receiver answers 421", async () => {
    const { seen, port } = await receiver(421);
    const send = createPinnedAgentWebhookSender({ allowLoopback: true, lookup: loopbackLookup });

    await expect(send(sendRequest(`http://127.0.0.1:${port}/hooks`))).resolves.toEqual({ status: 421 });

    expect(seen).toHaveLength(1);
    expect(seen[0].body).toBe('{"type":"order.updated"}');
  });

  it("opens no connection to a loopback receiver unless loopback is allowed", async () => {
    const { seen, port } = await receiver(200);
    const send = createPinnedAgentWebhookSender({ lookup: loopbackLookup });

    await expect(send(sendRequest(`http://127.0.0.1:${port}/hooks`))).resolves.toEqual({
      refused: "destination",
      retry: false,
    });
    await expect(send(sendRequest(`https://localhost:${port}/hooks`))).resolves.toEqual({
      refused: "destination",
      retry: false,
    });

    expect(seen).toHaveLength(0);
  });
});
