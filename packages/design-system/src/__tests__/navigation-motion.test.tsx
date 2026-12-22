// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNavigationScroll } from "../motion/navigation";
import { RouterMotionBoundary } from "../motion/react-router";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";

function Harness(props: Parameters<typeof useNavigationScroll>[0]) {
  useNavigationScroll(props);
  return <div data-testid="page" />;
}

describe("useNavigationScroll", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("starts pushed routes at the top after the route layout settles", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const { rerender } = render(<Harness locationKey="home" navigationType="push" settleFrames={0} />);

    act(() => rerender(<Harness locationKey="browse" navigationType="push" settleFrames={0} />));

    expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: "auto" });
  });

  it("restores the saved position when traversing back to a visited route", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    Object.defineProperty(window, "scrollX", { configurable: true, value: 0 });
    Object.defineProperty(window, "scrollY", { configurable: true, value: 420 });
    const { rerender } = render(<Harness locationKey="home" navigationType="push" settleFrames={0} />);

    act(() => rerender(<Harness locationKey="detail" navigationType="push" settleFrames={0} />));
    Object.defineProperty(window, "scrollY", { configurable: true, value: 84 });
    act(() => rerender(<Harness locationKey="home" navigationType="pop" settleFrames={0} />));

    expect(scrollTo).toHaveBeenLastCalledWith({ left: 0, top: 420, behavior: "auto" });
  });

  it("does not move the viewport when scroll ownership is disabled", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const { rerender } = render(<Harness locationKey="home" enabled={false} />);

    act(() => rerender(<Harness locationKey="browse" enabled={false} />));

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("honors top mode even when returning through history", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    Object.defineProperty(window, "scrollY", { configurable: true, value: 420 });
    const { rerender } = render(<Harness locationKey="home" navigationType="push" settleFrames={0} />);

    act(() => rerender(<Harness locationKey="detail" navigationType="push" settleFrames={0} />));
    act(() => rerender(<Harness locationKey="home" navigationType="pop" mode="top" settleFrames={0} />));

    expect(scrollTo).toHaveBeenLastCalledWith({ left: 0, top: 0, behavior: "auto" });
  });

  it("does not fight an intentional scroll before a delayed restore", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextFrame++;
      callbacks.set(id, callback);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id);
    });
    const flush = () => {
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of pending) void callback(0);
    };
    Object.defineProperty(window, "scrollY", { configurable: true, value: 420 });
    const { rerender } = render(<Harness locationKey="home" navigationType="push" settleFrames={2} />);

    act(() => rerender(<Harness locationKey="detail" navigationType="push" settleFrames={2} />));
    Object.defineProperty(window, "scrollY", { configurable: true, value: 84 });
    act(() => rerender(<Harness locationKey="home" navigationType="pop" settleFrames={2} />));
    void act(() => window.dispatchEvent(new Event("scroll")));
    flush();

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("takes explicit ownership of browser history restoration while mounted", () => {
    const previous = window.history.scrollRestoration;
    const { unmount } = render(<Harness locationKey="home" />);

    expect(window.history.scrollRestoration).toBe("manual");
    unmount();
    expect(window.history.scrollRestoration).toBe(previous);
  });
});

describe("RouterMotionBoundary", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("owns route transitions and scroll restoration from the router location key", async () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const router = createMemoryRouter(
      [
        {
          element: (
            <RouterMotionBoundary settleFrames={0}>
              <Outlet />
            </RouterMotionBoundary>
          ),
          children: [
            {
              path: "/catalog",
              element: <div>Catalog</div>,
            },
            {
              path: "/checkout",
              element: <div>Checkout</div>,
            },
          ],
        },
      ],
      { initialEntries: ["/catalog"] },
    );

    render(<RouterProvider router={router} />);
    expect(await screen.findByText("Catalog")).toBeTruthy();

    Object.defineProperty(window, "scrollY", { configurable: true, value: 420 });
    window.dispatchEvent(new Event("scroll"));

    await act(async () => {
      await router.navigate("/checkout");
    });

    expect(await screen.findByText("Checkout")).toBeTruthy();
    expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: "auto" });

    Object.defineProperty(window, "scrollY", { configurable: true, value: 84 });
    window.dispatchEvent(new Event("scroll"));
    await act(async () => {
      await router.navigate(-1);
    });

    expect(await screen.findByText("Catalog")).toBeTruthy();
    expect(scrollTo).toHaveBeenLastCalledWith({ left: 0, top: 420, behavior: "auto" });
    expect(document.querySelector('[data-ui-transition-state="entering"]')).toBeTruthy();
  });
});
