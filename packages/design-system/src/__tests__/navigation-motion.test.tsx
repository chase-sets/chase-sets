// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNavigationScroll } from "../motion/navigation";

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

  it("takes explicit ownership of browser history restoration while mounted", () => {
    const previous = window.history.scrollRestoration;
    const { unmount } = render(<Harness locationKey="home" />);

    expect(window.history.scrollRestoration).toBe("manual");
    unmount();
    expect(window.history.scrollRestoration).toBe(previous);
  });
});
