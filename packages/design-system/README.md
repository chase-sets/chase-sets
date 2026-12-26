# Chase Sets Design System

## Purpose

The Chase Sets design system is the canonical UI layer for all React web applications in this repository family.

Marketplace and admin applications should compose screens from exported design-system components only.

Use [Component Index](./COMPONENT_INDEX.md) to find the current generated root export surface, source module, documented purpose when one exists, and an example production consumer.

The shared product voice and semantic visual contract is [Ink & Foil Language](./INK_FOIL_LANGUAGE.md).
Read it before introducing a new surface treatment, marketing claim, image treatment, or
responsive pattern. The same roles are implemented for Corten in
`deployables/corten-pilot/platform/src/surface.rs`.

Application code should not introduce:

- raw layout HTML outside the app mount root
- app-owned CSS files
- one-off utility classes

## Catalog Decision

ADR-lite, 2026-06-13: choose Option 1, docs-as-catalog, for design-system discoverability. The canonical catalog is the generated [Component Index](./COMPONENT_INDEX.md), backed by the same export and production-consumer inventory as `scripts/check-design-system-dead-exports.mjs`.

Do not rebuild `deployables/design-system-showcase` as the default answer to component discovery. The showcase already rotted to deletion once, added runtime and CI maintenance surface, and duplicated the real-app validation model. Reconsider a showcase only after demonstrated design work needs interactive visual browsing that the generated index, markdown contracts, tests, and real marketplace/admin routes cannot satisfy.

## Foundations

- React component package: `packages/design-system/`
- Styling system: Tailwind CSS v4
- Primitive behavior layer: Base UI Shadcn-compatible primitives
- Theme model: Chase Sets marketplace theme with light, dark, and system semantic tokens
- Embedded surfaces: `embedded-surface-theme/v1` is the closed 34-slot neutral theme input; `resolveEmbeddedSurfaceTheme`, `embeddedSurfaceThemeSnapshot`, and `observeEmbeddedSurfaceTheme` read the nearest theme scope. The contract and host chrome do not promise provider theme parity or require provider-specific appearance mapping.
- Typography: IBM Plex Sans with tabular numerals for price, rating, quantity, fee, and total displays
- Motion runtime: Motion for React, configured centrally through `ChaseRoot`

## Prop Vocabulary

Design-system props use one vocabulary across the canonical layer:

- `tone` describes intent and semantic color, such as neutral, accent, success, warning, danger, or info.
- `variant` describes structural kind, not semantic intent.
- `Eyebrow` is the uppercase kicker above a heading: `variant` is the closed vocabulary `accent | primary` (default `accent`) naming the frozen per-site treatment, it always renders a `div`, and it accepts no `className`, `style`, or polymorphic `as`/`render`/`element` props.
- `NumericValue` is the closed inline role carrier for prices and market data: it always renders a `span`, its entire class string is the mono face plus tabular figures, it inherits the owner's size, weight, tone, and line height, and it accepts no `className`, `style`, or polymorphic `as`/`render`/`element` props.
- `elevation` describes surface treatment on `Card` and `Surface`. Cards use `flush | tinted | outlined | elevated`; `Surface` also accepts the narrative/workflow roles `editorial | spotlight | process` from the [Ink & Foil Language](./INK_FOIL_LANGUAGE.md). It is orthogonal to `variant`/`tone`: the semantic prop names the background family wherever a fill exists, while `elevation` decides the surface material and chrome. Omitting `elevation` on `Card` renders the quiet `outlined` treatment; omitting it on `Surface` renders exactly the `flush` treatment for its tone. Production Card and Surface roots must declare elevation explicitly, including roots inside composed emitters. Surface has no `elevated` boolean; use `elevation="elevated"` for raised chrome and opt-in glow.
- `size` describes control scale.
- `density` describes row scale and uses the canonical `comfortable | compact` vocabulary. Legacy `default` and `regular` inputs resolve to `comfortable`; marketplace components do not define a separate `focused` density.
- Icon slots use DS Icon registry names. Prefer leading or trailing slot names such as `leadingIcon?: IconName` and `trailingIcon?: IconName`; single icon slots should also accept `IconName` strings and render through the design-system `Icon` component.

### Surface-diet law: card = entity, furniture = flush

A card is for an entity a user acts on; page furniture stays flush. Reserve `elevation="elevated"` (glass, border, shadow) for entity tiles such as a listing a buyer can open, and render surrounding furniture — filter rails, section wrappers, explanatory panels — with `elevation="flush"` (no glass, no border, no shadow, no fill) or, when a soft fill helps grouping, `elevation="tinted"`. Example: a search-results page renders each listing as `<Card variant="product" elevation="elevated">` while the filter sidebar around it is `<Surface tone="muted" elevation="flush">`; the entity earns the raised chrome, the furniture does not compete with it. `elevation="outlined"` sits between: a hairline border with today's fill and no shadow.

### Brand foil vs holofoil

"Brand foil" is the visual-identity term for the gold gradient carried by the `--chase-logo-start`/`--chase-logo-mid`/`--chase-logo-end` tokens (exposed through `ThemeTokens` as `chaseLogoStart`/`chaseLogoMid`/`chaseLogoEnd`). It is deliberately distinct from `holofoil`, the catalog finish value owned by the Catalog context (`bounded-contexts/catalog/GLOSSARY.md`, the `holofoil` option key under Provider Option Value Synonym). Design-system docs and code use "brand foil" only for the identity gradient and never for card finishes; catalog finish vocabulary stays in the Catalog glossary.

## Spacing Scale

Spacing uses a canonical 0.25rem base unit exposed as `--space-unit`. The design-system spacing vocabulary is `SpaceToken` `0` through `12`, matching CSS custom properties `--space-0` through `--space-12` and Tailwind spacing keys `0` through `12`.

Use layout primitives (`Stack`, `Grid`, `Inline`, `Cluster`, `Inset`, `Surface`, and `Box`) with `gap`, `padding`, `paddingX`, or `paddingY` props before writing spacing utilities directly. When a direct utility is unavoidable inside a design-system component, use the same numeric vocabulary (`p-4`, `px-6`, `gap-3`, `space-y-2`); Tailwind resolves those keys through the `--space-*` tokens.

The scale is intentionally numeric instead of maintaining parallel aliases such as `xs` or `md`; one token value must mean the same size in TypeScript props, CSS variables, Tailwind utilities, and docs.

## Type Scale

The canonical type scale lives in `src/styles/styles.css`, is mirrored through `ThemeTokens.typography`, and is exposed to Tailwind in `tailwind.config.ts`.

- Font sizes: `text-3xs`, `text-2xs`, `text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl`, `text-2xl`, `text-3xl`, `text-4xl`, `text-5xl`.
- Line heights: size defaults for each font-size step plus `leading-none`, `leading-tight`, `leading-snug`, `leading-normal`, `leading-relaxed`, `leading-display`, `leading-hero`, `leading-badge`.
- Letter spacing: `tracking-none`, `tracking-normal`, `tracking-wide`, `tracking-label`.

Use `text-2xs` for compact labels, pills, and dense secondary metadata that previously drifted into `0.6875rem` to `0.72rem` one-offs. Use `text-3xs` only for constrained counters or badges that need a smaller numeric mark. Design-system components must use these named scale steps instead of arbitrary local font-size or line-height literals.

## Composition Rules

- `ChaseRoot` must wrap every application root.
- Route transitions use `PageTransition` and scroll ownership uses `useNavigationScroll` from `@chase-sets/design-system/motion/navigation`. Mount the scroll hook once at the document shell with the router's stable location key and navigation type. `pop` restores the visited position, `push` starts at the top, and `replace`/`reload` leave the viewport alone. A pending restore yields immediately to an intentional user or component scroll. Do not infer a key from a pathname, restore scroll inside a list or panel, or add route-local animation CSS.
- React Router applications should mount `RouterMotionBoundary` once in the shell's content slot. It derives the stable location key and navigation type, composes `PageTransition`, and delegates viewport ownership to `useNavigationScroll`; use `scrollMode="top"` only for an intentional flow that must not restore history.
- Page transitions and component transitions share the motion presets from `ChaseRoot`. Component transitions must preserve layout stability, keep focus ownership with the initiating control, and become inert under reduced motion. Scroll restoration is independent of visual motion so a reduced-motion user gets the same location semantics without animation.
- A visit that takes longer than 200 ms shows one line across the top of the screen until the next page is drawn. In the Corten hosts `PageTransition` on the layout's `<main>` draws it from `main[aria-busy]`, so every link, back step and GET form gets it: do not add route-local page spinners, blank the page that is being left, or block it. The control that was pressed may show its own busy state as well. Under reduced motion the line holds still.
- Application entrypoints must import `@chase-sets/design-system/styles.css` exactly once.
- `ChaseRoot` owns reduced-motion policy through `reducedMotion="user" | "always" | "never"` and all component motion should flow through that root contract.
- Interactive leaf controls forward refs to their focusable DOM node when callers may need focus management, native form submission, anchoring, measurement, or imperative integration. Layout, display, and pattern components that only expose prop bags do not forward refs unless a concrete consumer need exists; add the ref at the component's canonical design-system home instead of creating app-local wrappers.
- Layout should be built from primitives such as `Page`, `Grid`, `Stack`, `Surface`, and shell components.
- Do not nest cards or elevated surfaces. One nested child level is allowed only through `Inset`, which renders as a recessed cutout for metrics, fields, tables, and grouped controls. `Inset` must not contain another `Inset`, `Card`, `Surface`, or `DetailPanel`.
- Read-only detail rows inside a card-like parent must stay visually flat. Use `KeyValueList`'s default plain rows or unframed row dividers; do not wrap static key/value rows in another rounded bordered frame that reads like a nested card.
- Definition-list facts should preserve information locality. Use `KeyValueList`'s default paired layout for descriptive facts so values begin near their labels, `layout="grid"` for dense groups of short independent facts, and `layout="split"` only for compact summaries where far-edge value alignment improves scanning.
- Form screens should use `Field`, `FormSection`, and field controls rather than direct inputs.
- Panel interactions must use the canonical pattern taxonomy from [Panel Interaction Patterns](./PANEL_INTERACTIONS.md): `NavigationDrawer`, `Sidebar`, `SideSheet`, `BottomSheet`, `ModalDialog`, `Popover`/`Menu`, and `FullPage`. The package does not expose generic drawer or legacy dropdown aliases.
- Overlays should use design-system Dialog, Sheet, Popover, Tooltip, Menu, and AlertDialog primitives instead of route-local overlay CSS.
- Advanced, optional, risky, or low-frequency choices should use `ProgressiveDisclosure` or `ProgressiveDisclosureGroup` rather than app-local show/hide controls.
- Optional structured reference detail should use `ReferenceInfoTrigger` and `ReferenceInfoDialog`: linked text with a trailing `info` icon opening a design-system-owned reference-detail dialog or sheet equivalent. Do not use Tooltip, raw Popover, or local Dialog clones for reference-data facts, marketplace terms, payout calculations, matching rules, registration timing, stale-state recovery, or policy context. Use [Reference Info Popup](./REFERENCE_INFO.md) for the full admin and marketplace pattern contract.
- Data-heavy admin screens should use `DataTable`, `DetailPanel`, `FilterBar`, `BulkActionSurface`, `BulkActionBar`, `BulkActionPanel`, and `MetricStrip`.
- Dense admin areas with one primary workflow and supporting detours should use [Section Navigation](./SECTION_NAVIGATION.md) for desktop left-side menu groups and the approved grouped mobile selector.
- Dense admin rebuilds should use [Dense Admin Workbench Pattern](./DENSE_ADMIN_WORKBENCH.md) and its `DenseAdminWorkbenchProof` artifact to validate grouped navigation, dense tables, selected-record commands, contextual evidence sheets, and blocked/denied/degraded states before app adoption.
- Each list action slot should wrap bulk actions in one `BulkActionSurface` and render at most one `BulkActionBar`. Combine selected-scope and matching-scope work into that one bar instead of stacking bottom action bars.
- `BulkActionBar` should keep the selected-count fact visible, place the most likely safe action or configuration trigger in `primaryActions`, place supporting actions such as clearing selection in `secondaryActions`, and move advanced, rare, risky, or large action sets into `BulkActionPanel` or `overflowActions`.
- `DetailPanel` applies default vertical spacing between direct child content blocks.
- A bar at the foot of a phone's screen never covers the control with focus. In the Corten marketplace, a page whose bar stays in view sets `--page-bar-height`, which the shared scroll margin adds to the navigation's. Any other bar goes back to its place in the page while the keyboard is among the other controls. The Buy Cart and adding stock set a scroll margin of their own. A new page with such a bar joins `focusStaysInSight` in `smoke-mobile-buyer.mjs`, which tabs through each one.

## Forms

Production forms must use the exported `Form` primitive or an approved design-system adapter. Application code must not render lowercase JSX/HTML `<form>` directly, and route modules must not import framework `Form` directly outside an approved adapter boundary. Use the design-system form tests and the current [verification commands](./DESIGN_SYSTEM_MILESTONES.md) to guard this contract.

Use `Form` for native-post, GET filter, multipart upload, destructive action, sign-out, checkout, and external-submit flows:

```tsx
import { Button, Form, TextInput } from "@chase-sets/design-system";

export function ListingForm() {
  return (
    <Form id="listing-form" action="/account/listings" method="post" encType="multipart/form-data">
      <TextInput label="Listing name" name="listing_name" required />
      <input type="hidden" name="intent" value="publish" />
      <Button type="submit">Publish listing</Button>
    </Form>
  );
}
```

The primitive preserves native form behavior for `id`, `method`, `action`, `encType`, `target`, `ref`, hidden fields, external controls using the `form` attribute, `FormData`, and browser submission. Use `disabled`, `submitting`, `status`, and `validationSummaryId` to expose form-level state consistently while field adapters and higher-level patterns adopt the shared context.

Use `ValidationSummary`, `useFormState`, and `normalizeFormErrors` for controlled client forms that need dirty/touched state, validation timing, server error mapping, status text, counters, and form-level messages:

`Form` and `RouterForm` accept `errorAnnouncement="inline"` (the default) or `"summary"`. Select summary ownership in the same render as a populated `ValidationSummary` covering every displayed field error. Inline errors stay visible, invalid and described, but no longer have an alert/status role or live-region behavior; the summary keeps its existing alert semantics. Clear summary ownership with those errors. Do not select it for field failures absent from the summary. Ownership is not inferred from `validationSummaryId`, form status or mounting a summary. Each nearest form/provider defaults independently to inline announcements, while portal descendants retain their React provider scope. Status and counter announcements are unchanged. This policy does not focus anything; caller-controlled summary focus and natural field links remain unchanged.

```tsx
import { Button, Form, TextInput, ValidationSummary, useFormState } from "@chase-sets/design-system";

export function ContactForm() {
  const form = useFormState(
    { email: "", name: "" },
    {
      validate: (values) => ({
        email: values.email.includes("@") ? undefined : "Enter a valid email.",
        _form: values.name.trim() ? undefined : "Add a contact name.",
      }),
    },
  );
  const errors = [
    ...Object.entries(form.errors.fieldErrors).flatMap(([fieldId, messages]) =>
      (messages ?? []).map((message) => ({ fieldId, fieldName: fieldId, message })),
    ),
    ...form.errors.formErrors.map((message) => ({ message })),
  ];

  return (
    <Form
      id="contact-form"
      errorAnnouncement={errors.length > 0 ? "summary" : "inline"}
      validationSummaryId={errors.length > 0 ? "contact-errors" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        form.submitAttempted();
      }}
    >
      <ValidationSummary id="contact-errors" errors={errors} />
      <TextInput id="email" label="Email" description="Used for receipts." {...form.fieldProps("email")} />
      <TextInput id="name" label="Name" counter={`${form.values.name.length} characters`} {...form.fieldProps("name")} />
      <Button type="submit">Save</Button>
    </Form>
  );
}
```

Field controls should keep helper text visible when errors are present. Controls that expose `description`, `error`, `status`, or `counter` compose those IDs into `aria-describedby` in that order so validation summaries, async status, and character counts remain predictable.

`useFormState` supports synchronous validation through `validate()`/`submitAttempted()` and asynchronous validation through `validateAsync()`/`submitAttemptedAsync()`. Async validation exposes `validating`, suppresses stale results after field edits or reset, maps rejected validators into form-level errors, and clears stale field/form errors when the user edits. Use `reset()` after successful saves to clear dirty/touched/submitted metadata, and use `setSubmitting()` to coordinate long-running save state with `Form submitting`.

`ValidationSummary` links focus the invalid field target. If the target is a grouped control such as a fieldset, focus delegates to the first focusable control inside the group.
Pass a `ref` to focus the summary root after committing an action failure; the root has `tabIndex={-1}`, stays out of the tab order, and is never focused automatically.

For React Router route actions, import `RouterForm` from `@chase-sets/design-system/react-router` instead of importing `Form` from `react-router` directly:

```tsx
import { RouterForm } from "@chase-sets/design-system/react-router";

export function CheckoutActionForm() {
  return <RouterForm method="post" action="/checkout/start" />;
}
```

When `submitting` is omitted, `RouterForm` derives pending state from the accepted mutation submitter. The owning submitter receives `aria-busy` and remains enabled so its native name/value and focus are preserved; `pendingAnnouncement` optionally provides a polite live announcement. Explicit `submitting` remains caller-owned and disables the form's controls; add `keepControlsEnabled` to keep them enabled instead, publishing the submitter activated when submitting began as the `aria-busy` pending submitter and refusing repeat activations until the caller clears `submitting`.

The router adapter is a separate optional subpath so the core design-system entrypoint stays framework-neutral. `pnpm run check:no-legacy-forms` runs the final blocking guardrail: production code may not render lowercase `<form>` directly or import/use framework `Form` directly outside the approved design-system adapter.

Migration cleanup checklist:

- Replace production lowercase `<form>` with `Form` and direct `react-router` `Form` imports with `RouterForm`.
- Preserve `method`, `action`, `encType`, `target`, refs, hidden fields, external submit controls, and submitted field names.
- Remove obsolete route-local wrappers, duplicated parsing helpers, and temporary compatibility shims.
- Run `pnpm run check:no-legacy-forms` before completion; final mode must pass with zero legacy form files.

## Progressive Disclosure

Progressive disclosure is the package-wide default for advanced use cases. Keep required decision facts and the current primary action visible, then disclose supporting controls or deeper explanation through the exported disclosure primitives.

Use [Progressive Disclosure](./PROGRESSIVE_DISCLOSURE.md) for the full component contract, accessibility rules, and first-flow recommendations.

Use [Reference Info Popup](./REFERENCE_INFO.md) when the disclosure is optional structured reference detail behind a visible fact or label.

## Checkout Primitives

Use [Checkout Primitives](./CHECKOUT_PRIMITIVES.md) for Shopify-simple buy and sell checkout shells, summaries, sticky actions, saved-info rows, readiness prompts, recovery states, and confirmation panels. Checkout business rules remain in the Checkout bounded context; the design-system primitives should receive only customer-safe facts.

## Panel Interactions

Use [Panel Interaction Patterns](./PANEL_INTERACTIONS.md) to choose between navigation drawers, persistent sidebars, side sheets, bottom sheets, modal dialogs, popovers/menus, and full-page flows across desktop, tablet, mobile, and small mobile breakpoints.

The core rule is:

- Navigation helps users go somewhere.
- Sheets help users inspect, configure, or act while staying in context.
- Modal dialogs block until a decision is made.
- Popovers and menus are brief, lightweight, and anchored.
- Full pages are for complex, long, sequential, or focus-heavy tasks.

## Operational Workflows

Use [Operational Workflow Patterns](./OPERATIONAL_WORKFLOWS.md) for task-focused account workstations such as shipment packing. These patterns cover `WorkstationLayout`, task progress, scan-first inputs, quantity-aware line items, operational locks, sticky task footers, and copyable references. Operational banners explain workflow control and must stay separate from marketplace trust or conversion banners.

Use [Dense Admin Workbench Pattern](./DENSE_ADMIN_WORKBENCH.md) for rebuilt admin control planes where a primary operational path needs supporting detours, dense review queues, selected-record actions, evidence side sheets, and fail-closed blocker states.

## Data Visualization

Use [Chart Primitives](./CHART_PRIMITIVES.md) for `Sparkline` (inline mini price-trend, no axes) and `TimeSeriesChart` (multi-series line/step charts with band ranges, verified-sale markers, and a first-class minimum-sample state). Both are hand-rolled SVG — no charting dependency — colored exclusively from tone tokens, reduced-motion aware, and screen-reader accessible through a generated series summary. Market-analytics surfaces (m111/m112) are the canonical consumers.

## Responsive Defaults

- Mobile-first behavior is the default for every component.
- Layout and shell primitives span the viewport by default and preserve responsive horizontal gutters.
- `TimeSeriesChart` scales fluidly by default and only introduces horizontal scroll, inside its own container, when a caller sets `minChartWidth` for dense series; it never overflows the page.
- Width-capped layouts are opt-in through optional `width` props on layout and shell wrappers.
- Marketplace navigation uses bottom navigation on smaller screens.
- Admin navigation uses bottom navigation on smaller screens and persistent side navigation at larger breakpoints.
- `DataTable` defaults to stacked cards on mobile.

## Marketplace Direction

Marketplace-specific conversion rules, signal hierarchy, component coverage, and roadmap live in [Marketplace Design System Direction](./MARKETPLACE_SYSTEM.md). Keep this README focused on package-wide design-system contracts.

Patterns, components, and commerce exports answer different questions. Components are reusable UI building blocks and primitives such as `Button`, `DataTable`, and `Field`; use them when the screen already owns the workflow shape and needs one focused UI part. Patterns are larger reusable compositions and workflow shells such as app shells, panel taxonomy, dense admin workbenches, operational workflow modules, and checkout panels; use them when the choice is about screen structure or interaction model. Commerce exports under `packages/design-system/src/components/commerce/` are marketplace decision primitives for account trust, listings, search, item detail, checkout, notices, and dashboards; use them when buyer/seller decision signals or marketplace economics are part of the surface. `PriceBreakdown` is the commerce checkout primitive for subtotal, fees, shipping, tax, discounts, and final total; a single formatted price amount inside an existing card or row renders `formatMoney` (from `@chase-sets/localization`) directly in a `Text` element, without a dedicated money atom.

## Marketing Expression

Marketing pages use the same design system as the applications. They may use design-system-owned marketing patterns such as image heroes, proof bands, product previews, pricing/economics callouts, comparison blocks, and signup modules, but they must not introduce a separate flashy visual system or page-local styling overrides.

Marketing expression should make the first viewport persuasive through real product, economics, or trust signals while keeping typography, color tokens, spacing, motion, forms, and accessibility inside the canonical component contracts.

## Boundaries

The design system owns:

- tokens
- layout primitives
- styling
- interaction primitives
- app shells
- reusable marketplace/admin patterns
- shared motion primitives and transition presets

The design system does not own:

- business workflows
- API clients
- state management
- data fetching
- domain rules

Provider-owned embedded flows resolve this neutral contract; browser adapters document provider-specific limits.

## Validation

Use the real marketplace and admin applications as the default visual validation surfaces, and use `pnpm run test:design-system` for component-level regression checks.

`ROUTE_VISUAL_CONTRACT.json` lists the pages whose pictures are kept, and the cells
(viewport, theme, motion and forced colors) each is pictured in. For every page it says how
the loading, ready, empty and error states are reached and what each must show: its heading,
its next step and, where the heading alone does not tell it apart, words from the page. A
state a page cannot have is marked `notApplicable` with the reason.

The `route_evidence` tests in the public and marketplace hosts open each page against their
fixtures, check it, and take the picture. A capture fails when the page does not show what
the contract says, scrolls sideways, hides keyboard focus, covers its next step or breaks an
accessibility rule. `deployables/corten-pilot/scripts/validate-route-evidence.mjs` then
refuses a run that is missing any picture the contract asks for. Adding a page to the
contract is what brings it into the run; a path on its own proves nothing.

Use `packages/design-system/src/` as the canonical component inventory. Avoid maintaining hand-written component lists that can drift from exports.

No page of the Corten apps may write a raw color: `check:corten-paint-drift`
refuses one in admin, marketplace, and public views. Only the platform's copies
of the kit still hold some, in a budget that may only go down. The same check
keeps the surface roles in React, Corten, and `INK_FOIL_LANGUAGE.md` the same.

## Motion

- Use `Reveal` and `ViewTransition` for consumer-authored motion.
- Do not import `motion/react` directly from applications.
- Keep motion additive and restrained: emphasize route changes, overlays, navigation state, cards, and workflow transitions rather than ambient animation.
- All motion must degrade cleanly under reduced-motion mode.
