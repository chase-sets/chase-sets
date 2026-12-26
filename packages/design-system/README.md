# Chase Sets Design System

## Purpose

This package holds what every Chase Sets page looks like and says: the language, the tokens, the stylesheet and the icons.

- The marketplace, admin and public sites are Corten apps (`deployables/corten-pilot`). They read the tokens and icons exported from here and draw their pages with the parts in `deployables/corten-pilot/platform/src`. A new page starts there.
- The React parts serve what is still React: the views an agent shows in a chat (`deployables/agent-apps`), the browser extension, and a few pages that other records still name. Do not add a React part for a Corten page.

The product voice and the surface roles are the [Ink & Foil Language](./INK_FOIL_LANGUAGE.md). Read it before introducing a new surface treatment, marketing claim, image treatment, or responsive pattern. The same roles are implemented for Corten in `deployables/corten-pilot/platform/src/surface.rs`.

The [Component Index](./COMPONENT_INDEX.md) lists the React exports, their source and a current user of each.

Neither side writes app-owned colors, one-off type sizes, or a second look for something that exists.

## Catalog Decision

ADR-lite, 2026-06-13: choose Option 1, docs-as-catalog, for design-system discoverability. The canonical catalog is the generated [Component Index](./COMPONENT_INDEX.md), backed by the same export and production-consumer inventory as `scripts/check-design-system-dead-exports.mjs`.

Do not rebuild `deployables/design-system-showcase` as the default answer to component discovery. The showcase already rotted to deletion once, added runtime and CI maintenance surface, and duplicated the real-app validation model. Reconsider a showcase only after demonstrated design work needs interactive visual browsing that the generated index, markdown contracts, tests, and real marketplace/admin routes cannot satisfy.

## Foundations

- React component package: `packages/design-system/`
- Styling system: Tailwind CSS v4
- Primitive behavior layer: Base UI Shadcn-compatible primitives
- Theme model: Chase Sets marketplace theme with light, dark, and system semantic tokens
- Embedded surfaces: `embedded-surface-theme/v1` is the closed 34-slot neutral theme input; `resolveEmbeddedSurfaceTheme`, `embeddedSurfaceThemeSnapshot`, and `observeEmbeddedSurfaceTheme` read the nearest theme scope. The contract and host chrome do not promise provider theme parity or require provider-specific appearance mapping.
- Typography: Space Grotesk for headings, IBM Plex Sans for text and controls, and IBM Plex Mono with tabular numerals for a price, rating, quantity, fee, or total that stands alone ([Ink & Foil Language](./INK_FOIL_LANGUAGE.md#typography-and-data))
- Motion runtime: Motion for React, configured centrally through `ChaseRoot`

## Prop Vocabulary

Design-system props use one vocabulary across the canonical layer:

- `tone` describes intent and semantic color, such as neutral, accent, success, warning, danger, or info.
- `variant` describes structural kind, not semantic intent.
- `Eyebrow` is the uppercase kicker above a heading: `variant` is the closed vocabulary `accent | primary` (default `accent`) naming the frozen per-site treatment, it always renders a `div`, and it accepts no `className`, `style`, or polymorphic `as`/`render`/`element` props.
- `elevation` describes surface treatment on `Card` and `Surface`. Cards use `flush | tinted | outlined | elevated`; `Surface` also accepts the narrative/workflow roles `editorial | spotlight | process` from the [Ink & Foil Language](./INK_FOIL_LANGUAGE.md). It is orthogonal to `variant`/`tone`: the semantic prop names the background family wherever a fill exists, while `elevation` decides the surface material and chrome. Omitting `elevation` on `Card` renders the quiet `outlined` treatment; omitting it on `Surface` renders exactly the `flush` treatment for its tone. Production Card and Surface roots must declare elevation explicitly, including roots inside composed emitters. Surface has no `elevated` boolean; use `elevation="elevated"` for raised chrome and opt-in glow.
- `size` describes control scale.
- `density` describes row scale and is `comfortable | compact`. `ChaseRoot` sets it for the page; components do not define densities of their own.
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

These hold on every page:

- Do not nest cards or elevated surfaces.
- Read-only facts inside a card stay flat: rows with a hairline between them, not a second bordered box.
- A list has one bar for bulk actions. It says how many rows are chosen, and the likeliest safe action comes first.
- A visit that takes longer than 200 ms shows one line across the top of the screen until the next page is drawn. In the Corten hosts `PageTransition` on the layout's `<main>` draws it from `main[aria-busy]`, so every link, back step and GET form gets it: do not add route-local page spinners, blank the page that is being left, or block it. The control that was pressed may show its own busy state as well. Under reduced motion the line holds still.
- Going back returns to the place on the page the person left. That belongs to the runtime and the platform: do not restore scroll inside a list or a panel.
- A bar at the foot of a phone's screen never covers the control with focus. In the Corten marketplace, a page whose bar stays in view sets `--page-bar-height`, which the shared scroll margin adds to the navigation's. Any other bar goes back to its place in the page while the keyboard is among the other controls. The Buy Cart and adding stock set a scroll margin of their own. A new page with such a bar joins `focusStaysInSight` in `smoke-mobile-buyer.mjs`, which tabs through each one.

In the React package:

- `ChaseRoot` must wrap every application root. It owns the reduced-motion policy through `reducedMotion="user" | "always" | "never"`, and all component motion flows through it.
- Application entrypoints must import `@chase-sets/design-system/styles.css` exactly once.
- Interactive leaf controls forward refs to their focusable DOM node when callers may need focus management, native form submission, anchoring, measurement, or imperative integration.
- One nested child level is allowed only through `Inset`, a recessed cutout for metrics, fields, tables, and grouped controls. `Inset` must not contain another `Inset`, `Card`, or `Surface`.

## Forms

In Corten a form is a native `<form>` that posts, with the kit's `Field` around each control. The rest of this section is about React.

Production React forms must use the exported `Form` primitive or an approved design-system adapter. Application code must not render lowercase JSX/HTML `<form>` directly, and route modules must not import framework `Form` directly outside an approved adapter boundary. `pnpm run check:no-legacy-forms` refuses both; the other [verification commands](./DESIGN_SYSTEM_MILESTONES.md) guard the rest.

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

The primitive preserves native form behavior for `id`, `method`, `action`, `encType`, `target`, `ref`, hidden fields, external controls using the `form` attribute, `FormData`, and browser submission. Use `disabled`, `submitting`, `status`, and `validationSummaryId` to expose form-level state.

`normalizeFormErrors` turns a server's answer into field and form errors, and `ValidationSummary` lists them:

```tsx
import { Button, Form, TextInput, ValidationSummary, normalizeFormErrors } from "@chase-sets/design-system";

export function ContactForm({ refused }: { refused?: { email?: string; _form?: string } }) {
  const { fieldErrors, formErrors } = normalizeFormErrors<{ email: string }>(refused);
  const errors = [
    ...(fieldErrors.email ?? []).map((message) => ({ fieldId: "email", fieldName: "Email", message })),
    ...formErrors.map((message) => ({ message })),
  ];

  return (
    <Form
      id="contact-form"
      method="post"
      errorAnnouncement={errors.length > 0 ? "summary" : "inline"}
      validationSummaryId={errors.length > 0 ? "contact-errors" : undefined}
    >
      <ValidationSummary id="contact-errors" errors={errors} />
      <TextInput id="email" name="email" label="Email" description="Used for receipts." error={fieldErrors.email?.[0]} />
      <Button type="submit">Save</Button>
    </Form>
  );
}
```

`Form` and `RouterForm` accept `errorAnnouncement="inline"` (the default) or `"summary"`. Select summary ownership in the same render as a populated `ValidationSummary` covering every displayed field error. Inline errors stay visible, invalid and described, but no longer have an alert/status role or live-region behavior; the summary keeps its existing alert semantics. Clear summary ownership with those errors. Do not select it for field failures absent from the summary. Ownership is not inferred from `validationSummaryId`, form status or mounting a summary. Each nearest form/provider defaults independently to inline announcements, while portal descendants retain their React provider scope. Status and counter announcements are unchanged. This policy does not focus anything; caller-controlled summary focus and natural field links remain unchanged.

Field controls should keep helper text visible when errors are present. Controls that expose `description`, `error`, `status`, or `counter` compose those IDs into `aria-describedby` in that order so validation summaries, async status, and character counts remain predictable.

`ValidationSummary` links focus the invalid field target. If the target is a grouped control such as a fieldset, focus delegates to the first focusable control inside the group. Pass a `ref` to focus the summary root after committing an action failure; the root has `tabIndex={-1}`, stays out of the tab order, and is never focused automatically.

For React Router route actions, import `RouterForm` from `@chase-sets/design-system/react-router` instead of importing `Form` from `react-router` directly. It is a separate subpath so the core entrypoint stays framework-neutral.

When `submitting` is omitted, `RouterForm` derives pending state from the accepted mutation submitter. The owning submitter receives `aria-busy` and remains enabled so its native name/value and focus are preserved; `pendingAnnouncement` optionally provides a polite live announcement. Explicit `submitting` remains caller-owned and disables the form's controls; add `keepControlsEnabled` to keep them enabled instead, publishing the submitter activated when submitting began as the `aria-busy` pending submitter and refusing repeat activations until the caller clears `submitting`.

## Progressive Disclosure

[Progressive Disclosure](./PROGRESSIVE_DISCLOSURE.md) says what always stays in view and what may go behind its title.

## Panel Interactions

[Panel Interaction Patterns](./PANEL_INTERACTIONS.md) says when something is a page, a fold, a sheet, or a dialog, and how each one behaves.

## Responsive Defaults

- Start from the phone at every width, and keep every function on it.
- Page layouts fill the viewport and keep their gutters. A narrower page asks for it.
- A dense table becomes stacked rows on a phone, each value beside its label.

## Marketplace Direction

Marketplace-specific conversion rules, signal hierarchy and wording live in [Marketplace Design System Direction](./MARKETPLACE_SYSTEM.md). Keep this README focused on package-wide contracts.

## Marketing Expression

Marketing pages use the same design system as the applications. They must not introduce a separate flashy visual system or page-local styling overrides.

The first viewport persuades through real product, economics, or trust signals, while typography, color tokens, spacing, motion, forms, and accessibility stay inside the same contracts.

## Boundaries

The design system owns tokens, layout, styling, interaction parts, page shells and motion. It does not own business workflows, API clients, state management, data fetching or domain rules.

Provider-owned embedded flows resolve the neutral embedded-surface contract; browser adapters document provider-specific limits.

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
It also counts the rules in which a page draws its own button, notice, heading
size or gradient; `CORTEN_PAINT_BUDGET.json` holds those counts, and they may only
go down too.

## Motion

- Keep motion additive and restrained: emphasize route changes, overlays, navigation state, and cards rather than ambient animation.
- All motion must degrade cleanly under reduced-motion mode, and nothing waits for an animation.
- In React, do not import `motion/react` directly from applications.
