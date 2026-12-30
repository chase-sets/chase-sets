import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const channelsRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

type RouteContribution = Readonly<{
  routeId?: string;
  routePath?: string;
  fileExport?: string;
  sourceContext?: string;
  authorization?: { kind?: string; requiredPermissions?: readonly string[] };
}>;

type ShellContribution = Readonly<{
  deployable?: string;
  key?: string;
  href?: string;
  order?: number;
  requiredPermissions?: readonly string[];
}>;

function manifest() {
  return JSON.parse(readFileSync(join(channelsRoot, "context.json"), "utf8")) as {
    deployableContributions?: Array<{ deployable?: string; routes?: RouteContribution[] }>;
    shellContributions?: ShellContribution[];
  };
}

function marketplaceRoutes() {
  return (
    manifest()
      .deployableContributions?.filter((contribution) => contribution.deployable === "marketplace-web")
      .flatMap((contribution) => contribution.routes ?? []) ?? []
  );
}

describe("Channels marketplace route contributions", () => {
  it("declares the account-scoped connection list and detail routes", () => {
    expect(marketplaceRoutes()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          routeId: "channels-connections",
          routePath: "account/channels",
          sourceContext: "channels",
          authorization: expect.objectContaining({ requiredPermissions: ["channels.view"] }),
        }),
        expect.objectContaining({
          routeId: "channels-connection-detail",
          routePath: "account/channels/:connectionId",
          sourceContext: "channels",
          authorization: expect.objectContaining({ requiredPermissions: ["channels.view"] }),
        }),
      ]),
    );
  });

  it("keeps the marketplace routes as metadata-only records, since the Corten marketplace serves them", () => {
    const routes = marketplaceRoutes();
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.filter((route) => route.fileExport !== undefined)).toEqual([]);
  });

  it("gates the single Channels top-nav entry on channels.view and points at the reachable connection list", () => {
    const shellContributions =
      manifest().shellContributions?.filter((contribution) => contribution.deployable === "marketplace-web") ?? [];
    expect(shellContributions).toHaveLength(1);
    expect(shellContributions[0]).toMatchObject({
      deployable: "marketplace-web",
      href: "/account/channels",
      requiredPermissions: ["channels.view"],
    });
  });

  it("gates the admin support entry on support.platform.manage", () => {
    expect(manifest().shellContributions?.filter((contribution) => contribution.deployable === "admin-web")).toEqual([
      {
        deployable: "admin-web",
        slot: "primary-nav",
        key: "ebay-account-deletion-lookup",
        label: "eBay Deletion Lookup",
        icon: "search",
        href: "/ebay-account-deletion",
        section: "support",
        order: 7,
        visibility: "signed-in",
        requiredPermissions: ["support.platform.manage"],
      },
    ]);
  });
});
