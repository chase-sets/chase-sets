import { describe, expect, it, vi } from "vitest";
import {
  AGENT_WEBHOOK_ORDER_SCOPE,
  agentWebhookLoopbackAllowed,
  parseWebhookConfiguration,
  parseWebhookRegistration,
  resolveAgentWebhookSigningSecret,
  resolveAgentWebhookTargets,
} from "./agent-webhook-registration";

describe("parseWebhookRegistration", () => {
  it("returns no registration when no callback is supplied", () => {
    const result = parseWebhookRegistration({});
    expect(result).toEqual({ ok: true, registration: undefined });
  });

  it("accepts an HTTPS callback via the flat field", () => {
    const result = parseWebhookRegistration({ webhook_callback_url: "https://agent.example/hooks" });
    expect(result).toEqual({ ok: true, registration: { callbackUrl: "https://agent.example/hooks" } });
  });

  it("accepts a nested webhook object", () => {
    const result = parseWebhookRegistration({ webhook: { callback_url: "https://agent.example/hooks" } });
    expect(result).toEqual({ ok: true, registration: { callbackUrl: "https://agent.example/hooks" } });
  });

  it("rejects non-HTTPS remote callbacks", () => {
    const result = parseWebhookRegistration({ webhook_callback_url: "http://agent.example/hooks" });
    expect(result.ok).toBe(false);
  });

  it("rejects callbacks with a fragment", () => {
    const result = parseWebhookRegistration({ webhook_callback_url: "https://agent.example/hooks#frag" });
    expect(result.ok).toBe(false);
  });

  it.each([
    ["a private 10/8 address", "https://10.0.0.8/hooks"],
    ["a private 172.16/12 address", "https://172.16.0.1/hooks"],
    ["a private 192.168/16 address", "https://192.168.1.10/hooks"],
    ["a private address on another port", "https://10.0.0.8:8443/hooks"],
    ["an IPv4 loopback address", "https://127.0.0.1/hooks"],
    ["a loopback address written as one number", "https://2130706433/hooks"],
    ["a loopback address written in hexadecimal", "https://0x7f.0.0.1/hooks"],
    ["a link-local address", "https://169.254.10.10/hooks"],
    ["the link-local metadata address", "https://169.254.169.254/latest/meta-data"],
    ["a carrier-grade NAT address", "https://100.64.0.1/hooks"],
    ["the unspecified address", "https://0.0.0.0/hooks"],
    ["a multicast address", "https://224.0.0.1/hooks"],
    ["the IPv6 loopback address", "https://[::1]/hooks"],
    ["an IPv6 link-local address", "https://[fe80::1]/hooks"],
    ["an IPv6 unique-local address", "https://[fd00::1]/hooks"],
    ["an IPv4-mapped private address", "https://[::ffff:10.0.0.1]/hooks"],
    ["an IPv4-mapped loopback address", "https://[::ffff:127.0.0.1]/hooks"],
    ["a NAT64 address", "https://[64:ff9b::a00:1]/hooks"],
    ["a 6to4 address", "https://[2002:a00:1::1]/hooks"],
    ["the localhost name", "https://localhost/hooks"],
    ["a localhost name with a trailing dot", "https://localhost./hooks"],
    ["a name under localhost", "https://receiver.localhost/hooks"],
    ["plain HTTP to localhost", "http://localhost:4000/hooks"],
    ["plain HTTP to a loopback address", "http://127.0.0.1:4000/hooks"],
    ["a user name and password", "https://user:secret@agent.example/hooks"],
    ["a user name alone", "https://user@agent.example/hooks"],
    ["another scheme", "ftp://agent.example/hooks"],
  ])("refuses %s", (_name, callbackUrl) => {
    expect(parseWebhookRegistration({ webhook_callback_url: callbackUrl })).toEqual({
      ok: false,
      error: "webhook callback URL must be an HTTPS URL on a public internet host, without credentials or a fragment.",
    });
    expect(parseWebhookConfiguration({ callback_url: callbackUrl })).toMatchObject({ ok: false });
  });

  it.each(["https://agent.example:8443/hooks", "https://8.8.8.8/hooks", "https://[2606:4700:4700::1111]/hooks"])(
    "accepts a public HTTPS callback on any port: %s",
    (callbackUrl) => {
      expect(parseWebhookRegistration({ webhook_callback_url: callbackUrl })).toEqual({
        ok: true,
        registration: { callbackUrl },
      });
    },
  );

  describe("in local development", () => {
    const localDevelopment = { allowLoopback: true };

    it.each([
      "http://localhost:4000/hooks",
      "http://receiver.localhost:4000/hooks",
      "http://127.0.0.1:4000/hooks",
      "http://[::1]:4000/hooks",
      "https://localhost/hooks",
    ])("accepts the loopback callback %s", (callbackUrl) => {
      expect(parseWebhookRegistration({ webhook_callback_url: callbackUrl }, localDevelopment)).toEqual({
        ok: true,
        registration: { callbackUrl },
      });
      expect(parseWebhookConfiguration({ callback_url: callbackUrl }, localDevelopment)).toEqual({
        ok: true,
        configuration: { callbackUrl },
      });
    });

    it.each([
      "http://agent.example/hooks",
      "http://10.0.0.8/hooks",
      "https://10.0.0.8/hooks",
      "https://169.254.169.254/hooks",
      "https://[::ffff:127.0.0.1]/hooks",
      "https://user:secret@localhost/hooks",
    ])("still refuses %s", (callbackUrl) => {
      expect(parseWebhookRegistration({ webhook_callback_url: callbackUrl }, localDevelopment)).toMatchObject({
        ok: false,
      });
    });
  });
});

describe("agentWebhookLoopbackAllowed", () => {
  it.each(["dev", "local", "test"] as const)("is on in the %s environment", (environment) => {
    expect(agentWebhookLoopbackAllowed(environment)).toBe(true);
  });

  it.each(["production", "staging", "preview", "remote-dev"] as const)(
    "is off in the %s environment",
    (environment) => {
      expect(agentWebhookLoopbackAllowed(environment)).toBe(false);
    },
  );
});

describe("parseWebhookConfiguration", () => {
  it("accepts a replacement callback", () => {
    expect(parseWebhookConfiguration({ callback_url: "https://agent.example/new-hooks" })).toEqual({
      ok: true,
      configuration: { callbackUrl: "https://agent.example/new-hooks" },
    });
  });

  it("accepts null as an explicit disable operation", () => {
    expect(parseWebhookConfiguration({ callback_url: null })).toEqual({
      ok: true,
      configuration: { callbackUrl: null },
    });
  });

  it("requires the callback field", () => {
    expect(parseWebhookConfiguration({})).toMatchObject({ ok: false });
  });
});

describe("resolveAgentWebhookTargets", () => {
  it("agent-grant-revocation-downstream-fence denies a Grant revoked during the Auth lookup", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ client_id: "ocl_1", account_id: "acc_buyer", authorization_id: "grant_active" }],
      })
      .mockResolvedValue({ rows: [] });
    const clients = {
      query: vi.fn(async () => ({
        rows: [{ client_id: "ocl_1", webhook_callback_url: "https://synthetic.example/hooks" }],
      })),
    };
    expect(await resolveAgentWebhookTargets({ query } as never, clients as never, "acc_buyer")).toEqual([]);
  });
  it("joins active dev.ucp.shopping.order:read authorizations (Identity) to callback-bearing clients (Auth)", async () => {
    const linkedAuthorizationsQuery = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({
      rows: [{ client_id: "ocl_1", account_id: "acc_buyer", authorization_id: "grant_active" }],
      rowCount: 1,
    }));
    const oauthClientsQuery = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({
      rows: [{ client_id: "ocl_1", webhook_callback_url: "https://agent.example/hooks" }],
      rowCount: 1,
    }));

    const targets = await resolveAgentWebhookTargets(
      { query: linkedAuthorizationsQuery } as never,
      { query: oauthClientsQuery } as never,
      "acc_buyer",
    );

    expect(targets).toEqual([
      {
        clientId: "ocl_1",
        accountId: "acc_buyer",
        callbackUrl: "https://agent.example/hooks",
        grantIds: ["grant_active"],
      },
    ]);

    const [grantSql, grantValues] = linkedAuthorizationsQuery.mock.calls[0];
    expect(grantSql).toContain("FROM identity_linked_platform_authorizations");
    expect(grantSql).toContain("scopes ? $2");
    expect(AGENT_WEBHOOK_ORDER_SCOPE).toBe("dev.ucp.shopping.order:read");
    expect(grantValues).toEqual(["acc_buyer", "dev.ucp.shopping.order:read"]);

    const [clientSql, clientValues] = oauthClientsQuery.mock.calls[0];
    expect(clientSql).toContain("FROM identity_ucp_oauth_clients");
    expect(clientSql).toContain("webhook_callback_url IS NOT NULL");
    expect(clientValues).toEqual([["ocl_1"]]);
  });

  it("skips the client lookup when the account has no active authorizations", async () => {
    const linkedAuthorizationsQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const oauthClientsQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));

    const targets = await resolveAgentWebhookTargets(
      { query: linkedAuthorizationsQuery } as never,
      { query: oauthClientsQuery } as never,
      "acc_buyer",
    );

    expect(targets).toEqual([]);
    expect(oauthClientsQuery).not.toHaveBeenCalled();
  });
});

describe("resolveAgentWebhookSigningSecret", () => {
  it("returns the stored secret for a client", async () => {
    const query = vi.fn(async () => ({ rows: [{ webhook_signing_secret: "whsec_secret" }], rowCount: 1 }));
    expect(await resolveAgentWebhookSigningSecret({ query } as never, "ocl_1")).toBe("whsec_secret");
  });

  it("returns null when the client has no secret", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    expect(await resolveAgentWebhookSigningSecret({ query } as never, "ocl_1")).toBeNull();
  });
});
