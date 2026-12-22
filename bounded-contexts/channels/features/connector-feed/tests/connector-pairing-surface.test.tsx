// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";
import { ChaseRoot } from "@chase-sets/design-system";
import { RouterLinkAdapter } from "@chase-sets/design-system/react-router";
import { ConnectorPairingPanel, type PairingCodeNotice, type PairingPanelState } from "../ui/pairing-panel";

afterEach(cleanup);
function renderPanel(state: PairingPanelState, pending = false, generated?: PairingCodeNotice, available = true) {
  const router = createMemoryRouter([
    {
      path: "/",
      element: <ConnectorPairingPanel state={state} pending={pending} generated={generated} available={available} />,
    },
  ]);
  render(
    <ChaseRoot linkComponent={RouterLinkAdapter}>
      <RouterProvider router={router} />
    </ChaseRoot>,
  );
}
describe("connector-pairing-surface", () => {
  it.each(["unpaired", "code", "expired", "paired"] as const)(
    "renders %s using the existing seller-detail panel",
    (state) => {
      renderPanel({
        kind: "loaded",
        data: {
          state,
          pairingId: "pair_test",
          revision: 2,
          codeExpiresAt: "2026-09-14T12:10:00.000Z",
          lastSeenAt: null,
          grantorActive: state === "paired" ? true : null,
        },
      });
      expect(screen.getByText("Connector pairing")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Generate pairing code" })).toBeTruthy();
      if (state === "paired") expect(screen.getByText("Not seen yet")).toBeTruthy();
      if (state === "code") {
        expect(
          screen.getByText("Click the connector in your browser toolbar within ten minutes to finish pairing."),
        ).toBeTruthy();
        expect(screen.getByText("Expires 2026-09-14T12:10:00.000Z")).toBeTruthy();
      }
      if (state === "code" || state === "paired")
        expect(screen.getByRole("button", { name: "Unpair connector" })).toBeTruthy();
      else expect(screen.queryByRole("button", { name: "Unpair connector" })).toBeNull();
    },
  );
  it("renders recoverable errors without fabricating paired state", () => {
    renderPanel({ kind: "read-error" });
    expect(screen.getByText("Connector pairing unavailable")).toBeTruthy();
    expect(screen.queryByText("Connector paired")).toBeNull();
  });
  it("offers neither pairing action when unavailable, even with a known pairing", () => {
    renderPanel(
      {
        kind: "loaded",
        data: {
          state: "paired",
          pairingId: "pair_test",
          revision: 2,
          codeExpiresAt: "2026-09-14T12:10:00Z",
          lastSeenAt: null,
          grantorActive: true,
        },
      },
      false,
      undefined,
      false,
    );
    expect(screen.queryByRole("button", { name: "Generate pairing code" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unpair connector" })).toBeNull();
  });
  it("disables the action and shows progress during submission", () => {
    renderPanel(
      {
        kind: "loaded",
        data: {
          state: "unpaired",
          pairingId: null,
          revision: null,
          codeExpiresAt: null,
          lastSeenAt: null,
          grantorActive: null,
        },
      },
      true,
    );
    expect(screen.getByRole("button", { name: "Generate pairing code" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Updating connector pairing...")).toBeTruthy();
  });
  it("shows toolbar help and expiry without rendering the newly generated code anywhere in the DOM", () => {
    const generated = {
      pairingId: "pair_test",
      revision: 1,
      code: "x".repeat(43),
      expiresAt: "2026-09-14T12:10:00.000Z",
    };
    renderPanel(
      {
        kind: "loaded",
        data: {
          state: "code",
          pairingId: generated.pairingId,
          revision: 1,
          codeExpiresAt: generated.expiresAt,
          lastSeenAt: null,
          grantorActive: null,
        },
      },
      false,
      generated,
    );
    expect(document.body.innerHTML).not.toContain(generated.code);
    expect(
      screen.getByText("Click the connector in your browser toolbar within ten minutes to finish pairing."),
    ).toBeTruthy();
    expect(screen.getByText(`Expires ${generated.expiresAt}`)).toBeTruthy();
  });
  it("does not redisplay an old code after expiry or supersession", () => {
    const generated = {
      pairingId: "pair_old",
      revision: 1,
      code: "x".repeat(43),
      expiresAt: "2026-09-14T12:10:00.000Z",
    };
    renderPanel(
      {
        kind: "loaded",
        data: {
          state: "expired",
          pairingId: generated.pairingId,
          revision: 2,
          codeExpiresAt: generated.expiresAt,
          lastSeenAt: null,
          grantorActive: null,
        },
      },
      false,
      generated,
    );
    expect(screen.queryByText(generated.code)).toBeNull();
    expect(screen.getByRole("button", { name: "Generate pairing code" })).toBeTruthy();
  });
});
