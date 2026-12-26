import {
  forwardRef,
  type ComponentProps,
  type CSSProperties,
  type ElementType,
  type HTMLAttributes,
  type PropsWithChildren,
  type ReactNode,
  type Ref,
} from "react";
import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
import type { ResponsiveValue } from "../theme/tokens";
import { cx } from "../utils/cx";
import {
  resolveAlignClass,
  resolveColumnsClass,
  resolveDirectionClass,
  resolveJustifyClass,
  resolveResponsiveClass,
  resolveSystemProps,
  type AlignValue,
  type ColumnCount,
  type DirectionValue,
  type JustifyValue,
  type SpaceToken,
  type SystemProps,
} from "../utils/system";
import type { PolymorphicPrimitive, PolymorphicProps } from "./polymorphic";

type BoxElement = "div" | "section" | "article" | "aside" | "header" | "footer" | "main" | "nav" | "span";

type FrameProps = Omit<HTMLAttributes<HTMLElement>, "className" | "style">;

/**
 * Named minimum-width tokens shared by layout primitives.
 * - `0`: allow flex/grid children to shrink past their content size (`min-w-0`).
 * - `action`: reserve a comfortable minimum for an action column (`min-w-40`).
 */
export type MinWidthToken = "0" | "action";

const minWidthClasses: Record<MinWidthToken, string> = {
  0: "min-w-0",
  action: "min-w-40",
};

function resolveMinWidthClass(value?: MinWidthToken): string {
  return value ? minWidthClasses[value] : "";
}

export interface BoxOwnProps extends PropsWithChildren, SystemProps {
  element?: BoxElement;
  minWidth?: MinWidthToken;
}

export type BoxProps<TTarget extends ElementType = "div"> = PolymorphicProps<TTarget, BoxOwnProps>;

/** Plain container for any element, with padding, gap and text alignment from the shared tokens. */
export const Box = forwardRef(function Box(
  {
    as,
    render,
    element = "div",
    children,
    padding,
    paddingX,
    paddingY,
    gap,
    textAlign,
    minWidth,
    ...rest
  }: BoxProps<ElementType>,
  ref: Ref<unknown>,
) {
  const Component = (as ?? render ?? element) as ElementType;

  return (
    <Component
      {...rest}
      ref={ref}
      className={cx(
        resolveMinWidthClass(minWidth),
        resolveSystemProps({
          padding,
          paddingX,
          paddingY,
          gap,
          textAlign,
        }),
      )}
    >
      {children}
    </Component>
  );
}) as PolymorphicPrimitive<BoxOwnProps, "div">;

export type LayoutWidth = "narrow" | "content" | "wide" | "expanded" | "full";

/** The maximum-width class for each named page width. */
export const layoutWidthClasses: Record<LayoutWidth, string> = {
  narrow: "max-w-3xl",
  content: "max-w-5xl",
  wide: "max-w-7xl",
  expanded: "max-w-screen-2xl",
  full: "max-w-none",
};

export interface StackOwnProps extends PropsWithChildren {
  element?: BoxElement;
  direction?: ResponsiveValue<DirectionValue>;
  align?: ResponsiveValue<AlignValue>;
  justify?: ResponsiveValue<JustifyValue>;
  gap?: ResponsiveValue<SpaceToken>;
  minWidth?: MinWidthToken;
}

export type StackProps<TTarget extends ElementType = "div"> = PolymorphicProps<TTarget, StackOwnProps>;

/** Flex column, or row, with token spacing between its children. */
export const Stack = forwardRef(function Stack(
  {
    children,
    as,
    render,
    element = "div",
    direction = "column",
    align,
    justify,
    gap = 4,
    minWidth,
    ...rest
  }: StackProps<ElementType>,
  ref: Ref<unknown>,
) {
  const Component = (as ?? render ?? element) as ElementType;

  return (
    <Component
      {...rest}
      ref={ref}
      className={cx(
        "flex",
        resolveDirectionClass(direction),
        resolveAlignClass(align),
        resolveJustifyClass(justify),
        resolveMinWidthClass(minWidth),
        resolveSystemProps({ gap }),
      )}
    >
      {children}
    </Component>
  );
}) as PolymorphicPrimitive<StackOwnProps, "div">;

export interface InlineProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  gap?: ResponsiveValue<SpaceToken>;
  align?: ResponsiveValue<AlignValue>;
  wrap?: boolean;
}

/** Row of items with token spacing that wraps by default. */
export function Inline({ children, gap = 3, align = "center", wrap = true, ...rest }: InlineProps) {
  return (
    <div {...rest} className={cx("flex", wrap && "flex-wrap", resolveAlignClass(align), resolveSystemProps({ gap }))}>
      {children}
    </div>
  );
}

export interface ClusterProps extends InlineProps {
  justify?: ResponsiveValue<JustifyValue>;
}

/** Full-width wrapping row that spreads its items apart by default. */
export function Cluster({ children, justify = "between", gap = 3, align = "center", ...rest }: ClusterProps) {
  return (
    <div
      {...rest}
      className={cx(
        "flex w-full flex-wrap",
        resolveAlignClass(align),
        resolveJustifyClass(justify),
        resolveSystemProps({ gap }),
      )}
    >
      {children}
    </div>
  );
}

export interface IconRowProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  /** Leading icon (or other fixed-size adornment). Pinned with `shrink-0`. */
  icon: ReactNode;
  /** Cross-axis alignment of the icon against the content. Defaults to `start`. */
  align?: "start" | "center";
  /** Horizontal gap token between the icon and the content. */
  gap?: ResponsiveValue<SpaceToken>;
  /**
   * Nudge the icon down a hair so it optically aligns with the first text line
   * when `align="start"`. Ignored when `align="center"`. Defaults to `true`.
   */
  nudge?: boolean;
}

const iconRowAlignClasses: Record<NonNullable<IconRowProps["align"]>, string> = {
  start: "items-start",
  center: "items-center",
};

/**
 * Icon-beside-text row: a fixed-size icon slot (`shrink-0`, optional top-nudge)
 * next to a `min-w-0` content slot that wraps and truncates cleanly. Replaces the
 * hand-rolled `flex` + `shrink-0` + `min-w-0` trio repeated across the HOC layer.
 */
export function IconRow({ children, icon, align = "start", gap = 2, nudge = true, ...rest }: IconRowProps) {
  return (
    <div {...rest} className={cx("flex", iconRowAlignClasses[align], resolveSystemProps({ gap }))}>
      <span className={cx("shrink-0", align === "start" && nudge && "mt-0.5")} aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export interface GridProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  /**
   * Inline style hook. The primitive owns `grid-template-columns` (via
   * `templateColumns`) but merges any consumer style on top, so callers keep
   * passing layout data without reaching for a raw host element.
   */
  style?: CSSProperties;
  columns?: ResponsiveValue<ColumnCount>;
  /**
   * Explicit `grid-template-columns` track definition, applied via inline style
   * and merged with any incoming `style`. Keeps slice-specific track lists in the
   * consumer as plain data instead of a named variant baked into this primitive.
   * Takes precedence over `columns` when set. Pair with `stackUntil` to keep a
   * single stacked column below a breakpoint and only resolve the tracks above it.
   */
  templateColumns?: string;
  /**
   * Breakpoint below which `templateColumns` is suppressed (the grid renders as a
   * single stacked column) and only applies from that breakpoint up. Mirrors the
   * mobile-stack → desktop-tracks behavior line rows rely on.
   */
  stackUntil?: "sm" | "md" | "lg";
  gap?: ResponsiveValue<SpaceToken>;
  align?: ResponsiveValue<AlignValue>;
  justify?: ResponsiveValue<JustifyValue>;
}

const gridStackAlignClasses: Record<NonNullable<GridProps["stackUntil"]>, string> = {
  sm: "min-w-0 sm:items-start",
  md: "min-w-0 md:items-start",
  lg: "min-w-0 lg:items-start",
};

/** Grid with a column count for each breakpoint, or explicit tracks that can stack on small screens. */
export function Grid({
  children,
  columns = { base: 1, md: 2, xl: 3 },
  templateColumns,
  stackUntil,
  gap = 4,
  align,
  justify,
  style,
  ...rest
}: GridProps) {
  // When stacking below a breakpoint, the explicit tracks only apply at and above
  // it; below it the grid keeps its implicit single column. Otherwise the tracks
  // apply at every width.
  const trackStyle: CSSProperties | undefined = templateColumns
    ? stackUntil
      ? ({ [`--grid-template-columns-${stackUntil}`]: templateColumns } as CSSProperties)
      : { gridTemplateColumns: templateColumns }
    : undefined;

  return (
    <div
      {...rest}
      style={trackStyle ? { ...trackStyle, ...style } : style}
      className={cx(
        "grid",
        templateColumns ? (stackUntil ? gridStackAlignClasses[stackUntil] : undefined) : resolveColumnsClass(columns),
        stackUntil === "sm" && "sm:[grid-template-columns:var(--grid-template-columns-sm)]",
        stackUntil === "md" && "md:[grid-template-columns:var(--grid-template-columns-md)]",
        stackUntil === "lg" && "lg:[grid-template-columns:var(--grid-template-columns-lg)]",
        resolveAlignClass(align),
        resolveJustifyClass(justify),
        resolveSystemProps({ gap }),
      )}
    >
      {children}
    </div>
  );
}

export type AutoGridMinItemWidth = "sm" | "md" | "lg";

export interface AutoGridProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  minItemWidth?: ResponsiveValue<AutoGridMinItemWidth>;
  gap?: ResponsiveValue<SpaceToken>;
}

const autoGridWidthClasses: Record<AutoGridMinItemWidth, Record<"base" | "sm" | "md" | "lg" | "xl" | "2xl", string>> = {
  sm: {
    base: "grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]",
    sm: "sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]",
    md: "md:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]",
    lg: "lg:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]",
    xl: "xl:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]",
    "2xl": "2xl:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]",
  },
  md: {
    base: "grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]",
    sm: "sm:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]",
    md: "md:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]",
    lg: "lg:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]",
    xl: "xl:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]",
    "2xl": "2xl:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]",
  },
  lg: {
    base: "grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]",
    sm: "sm:grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]",
    md: "md:grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]",
    lg: "lg:grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]",
    xl: "xl:grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]",
    "2xl": "2xl:grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]",
  },
};

function resolveAutoGridWidthClass(value: ResponsiveValue<AutoGridMinItemWidth>): string {
  return resolveResponsiveClass(value, autoGridWidthClasses);
}

/** Grid that fits as many equal columns as the width allows, none narrower than `minItemWidth`. */
export function AutoGrid({ children, minItemWidth = "md", gap = 4, ...rest }: AutoGridProps) {
  return (
    <div {...rest} className={cx("grid", resolveAutoGridWidthClass(minItemWidth), resolveSystemProps({ gap }))}>
      {children}
    </div>
  );
}

export type FlexItemMinWidth = "control" | "none" | "0";

export interface FlexItemProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  minWidth?: ResponsiveValue<FlexItemMinWidth>;
  grow?: boolean;
}

const flexItemMinWidthClasses: Record<FlexItemMinWidth, Record<"base" | "sm" | "md" | "lg" | "xl" | "2xl", string>> = {
  control: {
    base: "min-w-[14rem]",
    sm: "sm:min-w-[14rem]",
    md: "md:min-w-[14rem]",
    lg: "lg:min-w-[14rem]",
    xl: "xl:min-w-[14rem]",
    "2xl": "2xl:min-w-[14rem]",
  },
  none: {
    base: "",
    sm: "",
    md: "",
    lg: "",
    xl: "",
    "2xl": "",
  },
  /** Allow the flex item to shrink past its content size instead of overflowing — needed for a truncating child. */
  "0": {
    base: "min-w-0",
    sm: "sm:min-w-0",
    md: "md:min-w-0",
    lg: "lg:min-w-0",
    xl: "xl:min-w-0",
    "2xl": "2xl:min-w-0",
  },
};

function resolveFlexItemMinWidthClass(value: ResponsiveValue<FlexItemMinWidth>): string {
  return resolveResponsiveClass(value, flexItemMinWidthClasses);
}

/** Child of a flex row that can grow and keep a minimum width. */
export function FlexItem({ children, minWidth = "none", grow = false, ...rest }: FlexItemProps) {
  return (
    <div {...rest} className={cx("max-w-full", grow && "flex-1", resolveFlexItemMinWidthClass(minWidth))}>
      {children}
    </div>
  );
}

export type InsetProps<TTarget extends ElementType = "div"> = BoxProps<TTarget>;

/** Bordered, recessed box for supporting content inside a card or panel. */
export const Inset = forwardRef(function Inset(
  {
    children,
    as,
    render,
    element = "div",
    padding = 4,
    paddingX,
    paddingY,
    gap,
    textAlign,
    ...rest
  }: InsetProps<ElementType>,
  ref: Ref<unknown>,
) {
  const Component = (as ?? render ?? element) as ElementType;

  return (
    <Component
      {...rest}
      ref={ref}
      className={cx(
        "inset-surface min-w-0 max-w-full rounded-tokenMd border",
        resolveSystemProps({ padding, paddingX, paddingY, gap, textAlign }),
      )}
    >
      {children}
    </Component>
  );
}) as PolymorphicPrimitive<BoxOwnProps, "div">;

export interface CenterProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  inline?: boolean;
  /** Which axes to center on. Defaults to both. */
  axis?: "both" | "horizontal" | "vertical";
}

const centerAxisClasses: Record<NonNullable<CenterProps["axis"]>, string> = {
  both: "items-center justify-center",
  horizontal: "justify-center",
  vertical: "items-center",
};

/** Centers its content on one axis or both. */
export function Center({ children, inline = false, axis = "both", ...rest }: CenterProps) {
  return (
    <div {...rest} className={cx(inline ? "inline-flex" : "flex", centerAxisClasses[axis])}>
      {children}
    </div>
  );
}

export interface EmbeddedProviderSurfaceProps extends PropsWithChildren, Omit<FrameProps, "children"> {
  /** Stable minimum viewport for third-party embedded account, payment, or verification flows. */
  minHeight?: "md" | "lg";
}

const embeddedProviderSurfaceMinHeightClasses: Record<
  NonNullable<EmbeddedProviderSurfaceProps["minHeight"]>,
  string
> = {
  md: cx(
    "min-h-[36rem] md:min-h-[44rem]",
    "[&_iframe]:min-h-[36rem] md:[&_iframe]:min-h-[44rem]",
    "[&>stripe-connect-account-management]:min-h-[36rem] md:[&>stripe-connect-account-management]:min-h-[44rem]",
    "[&>stripe-connect-account-onboarding]:min-h-[36rem] md:[&>stripe-connect-account-onboarding]:min-h-[44rem]",
  ),
  lg: cx(
    "min-h-[44rem] md:min-h-[52rem]",
    "[&_iframe]:min-h-[44rem] md:[&_iframe]:min-h-[52rem]",
    "[&>stripe-connect-account-management]:min-h-[44rem] md:[&>stripe-connect-account-management]:min-h-[52rem]",
    "[&>stripe-connect-account-onboarding]:min-h-[44rem] md:[&>stripe-connect-account-onboarding]:min-h-[52rem]",
  ),
};

/**
 * Full-width host for provider-managed embedded flows whose iframe dimensions
 * are controlled by a vendor runtime. Keeps the app-side viewport stable even
 * when the provider starts its iframe at a tiny loading height.
 */
export const EmbeddedProviderSurface = forwardRef(function EmbeddedProviderSurface(
  { children, minHeight = "md", ...rest }: EmbeddedProviderSurfaceProps,
  ref: Ref<HTMLDivElement>,
) {
  return (
    <div
      {...rest}
      ref={ref}
      className={cx(
        "block w-full min-w-0 overflow-visible [&>*]:w-full [&_iframe]:block [&_iframe]:w-full",
        "[&>stripe-connect-account-management]:block [&>stripe-connect-account-onboarding]:block",
        embeddedProviderSurfaceMinHeightClasses[minHeight],
      )}
    >
      {children}
    </div>
  );
});

/**
 * Structural surface tones name a background family (the canonical card-shell
 * fill, recessed wells, the brand-gradient accent, and a flat subtle frame).
 * Surface chrome — glass, border, shadow — is owned by the orthogonal
 * `elevation` prop, not by the tone.
 */
type SurfaceStructuralTone = "default" | "muted" | "accent" | "subtle";

/**
 * Semantic status tones tint a surface with the canonical
 * `border-{tone}-soft bg-{tone}-soft text-{tone}` token triple so notice,
 * status, and confirmation surfaces read their meaning from the token layer
 * instead of duplicated lookup maps or `color-mix` border tints.
 */
export type SurfaceSemanticTone = "neutral" | "info" | "success" | "warning" | "danger" | "trust" | "primary";

export type SurfaceTone = SurfaceStructuralTone | SurfaceSemanticTone;

export interface SurfaceOwnProps extends PropsWithChildren, SystemProps {
  element?: BoxElement;
  tone?: SurfaceTone;
  elevation?: "flush" | "tinted" | "outlined" | "elevated" | "editorial" | "spotlight" | "process";
  glow?: boolean;
}

export type SurfaceElevation = NonNullable<SurfaceOwnProps["elevation"]>;
type SurfaceChromeElevation = Exclude<SurfaceElevation, "elevated" | "editorial" | "spotlight" | "process">;
type SurfaceRole = Exclude<SurfaceElevation, SurfaceChromeElevation | "elevated">;

export type SurfaceProps<TTarget extends ElementType = "div"> = PolymorphicProps<TTarget, SurfaceOwnProps>;

/** Border, fill and text classes for each status tone. */
export const surfaceSemanticToneClasses: Record<SurfaceSemanticTone, string> = {
  neutral: "border-muted bg-surface-2 text-secondary",
  info: "border-info-soft bg-info-soft text-info",
  success: "border-success-soft bg-success-soft text-success",
  warning: "border-warning-soft bg-warning-soft text-warning",
  danger: "border-danger-soft bg-danger-soft text-danger",
  trust: "border-trust-soft bg-trust-soft text-trust",
  primary: "border-primary-soft bg-primary-soft text-primary",
};

const surfaceToneClasses: Record<SurfaceTone, string> = {
  default: "ds-glass bg-elevated",
  muted: "bg-surface-2",
  accent: "ds-brand-gradient text-accent-contrast",
  subtle: "bg-surface border-muted",
  ...surfaceSemanticToneClasses,
};

/**
 * Frozen tone treatments for the chrome-free elevations. Each tone's legacy
 * class string decomposes into fill, border tint, and text parts: `flush` keeps
 * only the text part (foreground, not chrome — except `accent`, whose contrast
 * text is legible only against its gradient fill), `tinted` renders the tone's
 * soft fill plus text with no chrome, and `outlined` renders a plain `border`
 * in the tone's border tint family plus today's fill and text. `surface-border`,
 * `ds-glass`, shadows, and `ds-glow` render only under unspecified legacy and
 * explicit `elevated`.
 */
const surfaceElevationToneClasses: Record<SurfaceChromeElevation, Record<SurfaceTone, string>> = {
  flush: {
    default: "",
    muted: "",
    accent: "",
    subtle: "",
    neutral: "text-secondary",
    info: "text-info",
    success: "text-success",
    warning: "text-warning",
    danger: "text-danger",
    trust: "text-trust",
    primary: "text-primary",
  },
  tinted: {
    default: "bg-surface-2",
    muted: "bg-surface-2",
    accent: "ds-brand-gradient text-accent-contrast",
    subtle: "bg-surface-2",
    neutral: "bg-surface-2 text-secondary",
    info: "bg-info-soft text-info",
    success: "bg-success-soft text-success",
    warning: "bg-warning-soft text-warning",
    danger: "bg-danger-soft text-danger",
    trust: "bg-trust-soft text-trust",
    primary: "bg-primary-soft text-primary",
  },
  outlined: {
    default: "border border-muted bg-elevated",
    muted: "border border-muted bg-surface-2",
    accent: "border border-muted ds-brand-gradient text-accent-contrast",
    subtle: "border border-muted bg-surface",
    neutral: "border border-muted bg-surface-2 text-secondary",
    info: "border border-info-soft bg-info-soft text-info",
    success: "border border-success-soft bg-success-soft text-success",
    warning: "border border-warning-soft bg-warning-soft text-warning",
    danger: "border border-danger-soft bg-danger-soft text-danger",
    trust: "border border-trust-soft bg-trust-soft text-trust",
    primary: "border border-primary-soft bg-primary-soft text-primary",
  },
};

/**
 * Narrative and workflow roles use named semantic treatments rather than
 * asking each consumer to rebuild gradients, line textures, or contrast rules.
 * These roles intentionally ignore `tone`: tone is for status, while the
 * role owns the material and chrome of the surface.
 */
const surfaceRoleClasses: Record<SurfaceRole, string> = {
  editorial: "ds-surface-editorial",
  spotlight: "ds-surface-spotlight",
  process: "ds-surface-process",
};

/**
 * Canonical flush-by-default furniture surface with tone-driven fills and
 * `flush`/`tinted`/`outlined`/`elevated` plus the narrative `editorial`,
 * `spotlight`, and workflow `process` intents.
 *
 * `tone` names the background family wherever a fill exists; `elevation` owns
 * fill presence and the surface chrome (glass, border, shadow). Omitting
 * `elevation` renders the `flush` treatment. Production roots must declare
 * their elevation explicitly; glow applies only to `elevated` surfaces.
 */
export const Surface = forwardRef(function Surface(
  {
    children,
    as,
    render,
    element = "div",
    tone = "default",
    elevation = "flush",
    glow = false,
    padding = 4,
    paddingX,
    paddingY,
    gap,
    textAlign,
    ...rest
  }: SurfaceProps<ElementType>,
  ref: Ref<unknown>,
) {
  const Component = (as ?? render ?? element) as ElementType;
  const systemClasses = resolveSystemProps({
    padding,
    paddingX,
    paddingY,
    gap,
    textAlign,
  });
  const treatmentClasses =
    elevation === "elevated"
      ? undefined
      : elevation in surfaceRoleClasses
        ? surfaceRoleClasses[elevation as SurfaceRole]
        : surfaceElevationToneClasses[elevation as SurfaceChromeElevation][tone];

  return (
    <Component
      {...rest}
      ref={ref}
      className={
        elevation === "elevated"
          ? cx(
              "surface-border min-w-0 max-w-full rounded-tokenLg",
              surfaceToneClasses[tone],
              systemClasses,
              "shadow-tokenLg",
              glow && "ds-glow",
            )
          : cx("min-w-0 max-w-full rounded-tokenLg", treatmentClasses, systemClasses)
      }
    >
      {children}
    </Component>
  );
}) as PolymorphicPrimitive<SurfaceOwnProps, "div">;

export interface DividerProps extends Omit<ComponentProps<typeof SeparatorPrimitive>, "className" | "style"> {
  decorative?: boolean;
}

/** Horizontal or vertical rule; decorative by default, so assistive technology skips it. */
export function Divider({ orientation = "horizontal", decorative = true, ...rest }: DividerProps) {
  return (
    <SeparatorPrimitive
      {...rest}
      aria-hidden={decorative || undefined}
      orientation={orientation}
      className={cx("shrink-0 bg-border", orientation === "horizontal" ? "h-px w-full" : "h-full w-px")}
    />
  );
}

export interface VisuallyHiddenProps extends PropsWithChildren, Omit<FrameProps, "children"> {}

/** Text for assistive technology only. */
export function VisuallyHidden({ children, ...rest }: VisuallyHiddenProps) {
  return (
    <span {...rest} className="sr-only">
      {children}
    </span>
  );
}

export type LiveRegionPoliteness = "polite" | "assertive";

export interface LiveRegionProps extends PropsWithChildren, Omit<FrameProps, "children" | "role"> {
  politeness?: LiveRegionPoliteness;
  atomic?: boolean;
}

/**
 * Assistive-technology announcement region. `assertive` maps to `role="alert"`
 * for urgent validation or handoff failures; `polite` maps to `role="status"`
 * for non-blocking updates.
 */
export function LiveRegion({ children, politeness = "assertive", atomic = true, ...rest }: LiveRegionProps) {
  return (
    <div {...rest} role={politeness === "assertive" ? "alert" : "status"} aria-live={politeness} aria-atomic={atomic}>
      {children}
    </div>
  );
}
