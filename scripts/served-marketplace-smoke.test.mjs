import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { smokeServedMarketplace } from "./served-marketplace-smoke.mjs";

const { steps } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8")).jobs[
  "deploy-production"
];
const step = steps.find(({ name }) => name === "Smoke served marketplace invitation gate");
const upload = steps.find(({ name }) => name === "Upload served marketplace smoke evidence");
const evidencePath = "artifacts/release-health/served-marketplace-smoke.json";

const page = '<html><head><meta name="robots" content="noindex,nofollow"/></head></html>';
const refusal = JSON.stringify({ error: { code: "registration_admission_required" } });
const passing = {
  root: { status: 200, noindex: true },
  registration: { status: 403, code: "registration_admission_required" },
  malformedInvitation: { status: 200 },
};

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

// Answers like the marketplace, except where a test changes a route. A route set to null never answers.
async function marketplace(changes = {}) {
  const routes = {
    "GET /": [200, page],
    "POST /api/auth/register": [403, refusal],
    "GET /invite/ivt_malformed?token=malformed": [200, "This invitation can't be used."],
    ...changes,
  };
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const route = `${request.method} ${request.url}`;
    requests.push({ route, type: request.headers["content-type"], body });
    if (routes[route] === null) return;
    const [status, answer, headers] = routes[route] ?? [404, ""];
    response.writeHead(status, headers).end(answer);
  });
  servers.push(server);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

describe("served marketplace smoke", () => {
  it("records the page, the refused registration and the invitation route", async () => {
    const { url, requests } = await marketplace();

    expect(await smokeServedMarketplace(url)).toEqual({
      schemaVersion: "served-marketplace-smoke/v1",
      checkedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      baseUrl: url,
      ...passing,
    });
    expect(requests).toEqual([
      { route: "GET /", type: undefined, body: "" },
      {
        route: "POST /api/auth/register",
        type: "application/json",
        body: '{"email":"served-marketplace-smoke-uninvited@invalid.example"}',
      },
      { route: "GET /invite/ivt_malformed?token=malformed", type: undefined, body: "" },
    ]);
  });

  it("accepts an invitation route that redirects, without following it", async () => {
    const { url, requests } = await marketplace({
      "GET /invite/ivt_malformed?token=malformed": [302, "", { location: "/sign-in" }],
    });
    const evidence = await smokeServedMarketplace(url);

    expect(evidence.failure).toBeUndefined();
    expect(evidence.malformedInvitation).toEqual({ status: 302 });
    expect(requests).toHaveLength(3);
  });

  const root = "GET /";
  const register = "POST /api/auth/register";
  const invite = "GET /invite/ivt_malformed?token=malformed";
  const refused = "Unauthenticated registration must return 403 registration_admission_required; got";
  it.each([
    ["an unavailable page", root, [503, page], "Served marketplace root must return 200; got 503."],
    ["a redirected page", root, [302, page, { location: "/x" }], "Served marketplace root must return 200; got 302."],
    [
      "a page without a robots tag",
      root,
      [200, "<html/>"],
      "Served marketplace root must render noindex,nofollow metadata.",
    ],
    [
      "a page open to search engines",
      root,
      [200, page.replace("noindex,nofollow", "index,follow")],
      "Served marketplace root must render noindex,nofollow metadata.",
    ],
    ["an accepted registration", register, [201, "{}"], `${refused} 201 missing-code.`],
    ["another refusal", register, [403, '{"error":{"code":"other"}}'], `${refused} 403 other.`],
    [
      "the refusal's code on another status",
      register,
      [400, refusal],
      `${refused} 400 registration_admission_required.`,
    ],
    ["a refusal that is not JSON", register, [403, "<html/>"], `${refused} 403 missing-code.`],
    [
      "a missing invitation route",
      invite,
      [404, ""],
      "Malformed invitation route must remain routed with 200 or 302; got 404.",
    ],
  ])("fails on %s and records what answered", async (_name, route, answer, failure) => {
    const { url } = await marketplace({ [route]: answer });
    const evidence = await smokeServedMarketplace(url);

    expect(evidence).toMatchObject({ result: "failed", failure });
    const answered = {
      [root]: evidence.root,
      [register]: evidence.registration,
      [invite]: evidence.malformedInvitation,
    };
    expect(answered[route].status).toBe(answer[0]);
    const order = [root, register, invite];
    for (const later of order.slice(order.indexOf(route) + 1)) expect(answered[later]).toBeNull();
  });

  it("fails when a request gets no answer", async () => {
    const { url } = await marketplace({ [register]: null });
    const evidence = await smokeServedMarketplace(url, { timeoutMs: 500 });

    expect(evidence).toMatchObject({ result: "failed", root: passing.root, registration: null });
    expect(evidence.failure).toMatch(/^Served marketplace did not answer: .*timeout/);
  });

  it("names the network error when the marketplace can't be reached", async () => {
    const { url } = await marketplace();
    await new Promise((done) => servers.pop().close(done));

    expect((await smokeServedMarketplace(url)).failure).toBe("Served marketplace did not answer: ECONNREFUSED");
  });
});

describe("Smoke served marketplace invitation gate", () => {
  it("runs, like its evidence upload, only while the marketplace is served but not public", () => {
    expect(upload.if).toBe(`always() && ${step.if}`);
    expect(step.if).toContain("env.TF_VAR_production_marketplace_served == 'true'");
    expect(step.if).toContain("env.TF_VAR_production_marketplace_public_enabled != 'true'");
    expect(step.run).toContain('"https://marketplace.chasesets.com"');
  });

  // The stand-in for git is a shell script, which Windows cannot start by that name.
  it.skipIf(process.platform === "win32").each([
    ["passes", {}, 0, passing],
    ["fails", { "GET /": [500, ""] }, 1, { result: "failed", root: { status: 500, noindex: false } }],
  ])(
    "%s with the marketplace and replaces the evidence the job started with",
    async (_name, changes, status, expected) => {
      const { url } = await marketplace(changes);
      const folder = mkdtempSync(join(tmpdir(), "served-marketplace-"));
      try {
        const bin = join(folder, "bin");
        const release = join(folder, "release");
        mkdirSync(bin);
        mkdirSync(join(release, "artifacts/release-health"), { recursive: true });
        writeFileSync(
          join(bin, "git"),
          '#!/bin/sh\n[ "$1 $2" = "archive $GITHUB_SHA" ] || exit 9; shift 2; exec tar -c -C "$STUB_COMMIT" "$@"\n',
          { mode: 0o755 },
        );
        writeFileSync(join(release, evidencePath), '{"result":"incomplete"}');
        const child = spawn("bash", ["-e", "-c", step.run.replace("https://marketplace.chasesets.com", url)], {
          cwd: release,
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_WORKSPACE: release,
            GITHUB_SHA: "a".repeat(40),
            RUNNER_TEMP: folder,
            STUB_COMMIT: resolve("."),
          },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        const exit = await new Promise((done) => child.on("close", done));

        expect(exit, stderr).toBe(status);
        const evidence = JSON.parse(readFileSync(join(release, evidencePath), "utf8"));
        expect(evidence).toMatchObject(expected);
        expect(stderr.trim()).toBe(evidence.failure ?? "");
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});
