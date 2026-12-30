import {
  createContext,
  useEffect,
  useContext,
  useMemo,
  useSyncExternalStore,
  useState,
  type HTMLAttributes,
  type PropsWithChildren,
} from "react";
import { MotionConfig } from "motion/react";
import { resolveChaseMotion, type ChaseMotionSettings, type ReducedMotionSetting } from "../motion/config";
import { cx } from "../utils/cx";
import { AnchorLink, LinkAdapterProvider, type LinkComponent } from "./link-adapter";
import { resolveThemeOverrideStyle, type ColorMode, type DensityMode, type ThemeOverrides } from "./tokens";

const MotionContext = createContext<ChaseMotionSettings>(resolveChaseMotion(undefined, "user", false));

type RootFrameProps = Omit<HTMLAttributes<HTMLDivElement>, "className" | "style">;

export interface ChaseRootProps extends PropsWithChildren, RootFrameProps {
  density?: DensityMode;
  reducedMotion?: ReducedMotionSetting;
  colorMode?: ColorMode;
  theme?: ThemeOverrides;
  /**
   * The component `LinkButton` renders its href through. Defaults to a plain `<a>`
   * (full document navigation). Apps with a
   * router register it once here — see `RouterLinkAdapter` in
   * `@chase-sets/design-system/react-router` for the React Router 7 implementation.
   */
  linkComponent?: LinkComponent;
}

function subscribeToReducedMotion(callback: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }

  const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const listener = () => callback();

  if (typeof mediaQuery.addEventListener === "function") {
    mediaQuery.addEventListener("change", listener);
    return () => mediaQuery.removeEventListener("change", listener);
  }

  mediaQuery.addListener(listener);
  return () => mediaQuery.removeListener(listener);
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }

  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Root every design-system tree is rendered in; it sets the color mode, density, reduced motion,
 * theme overrides and link component.
 */
export function ChaseRoot({
  children,
  density = "comfortable",
  reducedMotion = "user",
  colorMode = "system",
  theme,
  linkComponent = AnchorLink,
  ...rest
}: ChaseRootProps) {
  const [hasMounted, setHasMounted] = useState(false);
  const systemReducedMotion = useSyncExternalStore(subscribeToReducedMotion, getReducedMotionSnapshot, () => false);
  const resolvedReducedMotion =
    reducedMotion === "always" ? true : reducedMotion === "never" ? false : hasMounted && systemReducedMotion;
  const motionSettings = useMemo(
    () => resolveChaseMotion(theme, reducedMotion, resolvedReducedMotion),
    [theme, reducedMotion, resolvedReducedMotion],
  );
  const motionReducedMotion = resolvedReducedMotion ? "always" : "never";

  useEffect(() => {
    setHasMounted(true);
  }, []);

  return (
    <LinkAdapterProvider value={linkComponent}>
      <MotionContext.Provider value={motionSettings}>
        <MotionConfig
          reducedMotion={motionReducedMotion}
          transition={{
            duration: motionSettings.durations.base,
            ease: motionSettings.easing,
          }}
        >
          <div
            {...rest}
            data-chase-theme=""
            data-color-mode={colorMode}
            data-density={density}
            data-reduced-motion={resolvedReducedMotion ? "true" : "false"}
            className={cx(
              "chase-root relative isolate min-h-screen w-full min-w-0 max-w-full overflow-x-clip bg-background font-body text-foreground",
            )}
            style={resolveThemeOverrideStyle(theme)}
          >
            {children}
          </div>
        </MotionConfig>
      </MotionContext.Provider>
    </LinkAdapterProvider>
  );
}

/** Motion settings of the nearest `ChaseRoot`. */
export function useChaseMotion(): ChaseMotionSettings {
  return useContext(MotionContext);
}
