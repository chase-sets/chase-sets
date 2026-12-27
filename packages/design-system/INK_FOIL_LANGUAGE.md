# Ink & Foil Language

Ink & Foil is the product language for Chase Sets: precise enough for a buyer comparing copies,
warm enough for a collector discovering a set, and operationally calm enough for a seller or
operator resolving the next task.

This document is the shared contract for React design-system consumers and the Corten pilot. The
implementation vocabulary is intentionally small. A page may compose these roles, but it must not
invent a competing surface, tone, or copy system.

## Product Promise

Chase Sets helps people find the precise item and make a whole order economical. It helps stores
and individual sellers keep stock and orders accurate. Every screen should make the next decision
legible without overstating availability, savings, automation, condition, or profit.

The product is merchandise-neutral and all-value: model the item, condition, provenance, and
fulfillment evidence as data rather than baking a card-only assumption into the interface. The
initial launch assortment is trading-card singles at every price point, graded cards, and sealed
product such as booster and collection boxes. Other merchandise categories, including supplies,
apparel, figures, and plush, should fit the same item and variant model as they become available.
Catalog art is evidence for an item, not an endorsement by the publisher. When an image is
unavailable, preserve the item identity and use the neutral fallback rather than inventing a face.

## Semantic Roles

| Role | Use for | Treatment | Example |
| --- | --- | --- | --- |
| `flush` | Page furniture and quiet grouping | No fill, border, or shadow | FAQ and shell sections |
| `tinted` | A calm contextual grouping | Soft surface fill, no elevation | Cart overview or filter context |
| `outlined` | A bounded comparison or boundary | Hairline border and surface fill | Fee comparison |
| `elevated` | An entity a person can act on | Border, fill, and shadow | A listing or product entity |
| `editorial` | Narrative product explanation | Brand-foil wash and quiet border | Launch story or game roster |
| `spotlight` | One primary moment | Dark foil field, high contrast, restrained glow | Hero or final CTA |
| `process` | Sequential work and operational state | Structured line texture and boundary | Seller queue or operations queue |

Surface treatment is separate from layout and semantics. A heading still belongs in a semantic
`section`, `header`, or `article`; a surface role only supplies paint. Do not use an elevated
surface for page furniture, nest elevated surfaces, or use a surface role to signal a status that
belongs to a badge or alert.

A message set apart from the content (something failed, needs doing, is done, or is worth knowing) is
the soft kit alert everywhere. In Corten, write it as `Callout::INFO`, `SUCCESS`, `WARNING`, or
`DANGER` on an element that keeps its own role, focus, and id. A page may place that box but not
paint one of its own: `check:corten-paint-drift` counts the page rules that fill a box with a status
color and lets the count only go down. What it still counts in admin and public are badges, toasts,
and previews, not notices.

Nothing to show, and could not show it, never look alike. A list with nothing in it is the shared
`EmptyState`: what is empty in a few words, why or what would fill it when that is not obvious, and at
most one button for the next step. It is not a warning, and it never stands for a read that failed: a
part that could not be read says so in a `Callout` with a way to try again, and a whole page that
could not be shown (not found, refused, offline) is `RecoveryState`, whose one leading button is the
way on. After a write with no answer, neither offers to repeat it. A dashed edge means "put a file
here" or "a picture is missing"; `check:corten-paint-drift` refuses it anywhere else.

A list or a form that most visits do not need goes behind its title, in Corten with the shared
`Fold`: a box of its own, for a part of the page. A few more facts inside a part, which already has a
box, go behind one line of text, `FoldLine`. A list of parts that open one at a time is the kit's
`Accordion`, and a question a button asks may open under that button. `check:corten-paint-drift`
refuses any other fold, except the few it names whose closed line carries more than a title: a state, a
count or a price. A folded list says how much it holds, in its title or its note ("2 references"). Draw the
fold open when somebody has to act on what is inside, such as a refused form. Do not fold a part
that is empty or a single value: say it in plain view. Keep the button that adds to a list outside
the list's fold.

Aim for one filled primary action on a page: the first thing the person should do there. The same
action on every row of a list is `outline`, a search or filter button beside a list is `outline`, and
a link that only opens the row is `ghost`. Red is for the button that does what cannot be undone,
whether it confirms a question or acts at once. A control that only opens that question is not red,
and neither is one that takes a row off a list it can be put back on. Every other button is `outline`:
the kit's filled gray `secondary` is a second way to say the same thing, and pages do not use it. In
Corten, `check:corten-paint-drift` refuses `secondary`, a red link or summary, a red button that opens a
dialog, a page's own rule that colors a button or its words red, and a filled button on a filter form. The route pictures and the operator page smoke refuse a page, or an open
dialog, that shows two different filled buttons at once.

What is chosen never looks like that primary action. The current page, filter, sort, page number, or
option is soft primary: `--color-primary-soft` with primary text and, where it has a border, a
primary border. Two to four choices that swap one view are a segmented control, whose chosen part is
raised instead. Say it in the markup with `aria-current`, `aria-pressed`, or a checked input; the
paint follows from that. A filter or a choice drawn as a pill is the shared `Chip` in Corten, and a
passive label is a `Badge`. `check:corten-paint-drift` refuses a page's own `.chip` and a solid fill
on a chosen control.

The `spotlight` role is a dark foil field in both color modes. Its background, card, foreground,
and border use the canonical `spotlight-*` tokens exported to Corten; consumers must not substitute
page-local hex values for this role. In Corten its element also carries `data-theme="dark"`, so a
card, field, or banner inside it reads the dark palette; `check:corten-paint-drift` fails without it.
Work screens (payment, pricing, imports) use neither a spotlight nor an editorial surface, no artwork
and no gradient of their own. The step a person acts on there is `elevated`, and a running or reviewed
operation is `process`. `check:corten-paint-drift` names the few pages that may tell a story, and
counts the gradients pages still mix themselves.

A role with a border insets its contents: Corten's `editorial`, `spotlight`, and `process` bring their
own padding, which a screen may replace but not remove. Put a form or a status straight on the surface
instead of in a second bordered card. A section that only groups its own cards or a table is `flush`;
`tinted` is for a short grouping that sets its own padding.

A list of records in the admin app is the kit's `Table` on `TableSheet`: `FRAMED` on the page, `PLAIN` in
a card, which is the box already. Its rows stack under their own headings on a phone.
The two attention lists are the exception: each item is a card on a phone, with its action beside its
name. `check:corten-paint-drift` refuses any other admin table off the sheet, and a page's own table
borders; a page may still give one column its own width.

## Typography And Data

- Lead with the human outcome, then the proof or next action.
- Use the canonical type scale. Display headings use Space Grotesk; body, labels, and controls use
  IBM Plex Sans. A figure that stands alone (a price, quantity, rating, fee, or total in its own
  cell, row, or tile) uses IBM Plex Mono with tabular numerals. An amount inside a sentence or a
  button keeps the face of the words around it. Words where a figure would stand ("Not set", "None
  scheduled") use the display face in a tile and the body face in a row, never mono.
- In Corten, `NumericValue` draws the figure, `MoneyDisplay` keeps an amount apart from the words
  that replace it, `StatValue` does both in a `Stat`, and `UnitValue` keeps the unit beside a figure
  ("$10.00 each") in the words' own face.
- A heading comes in five sizes, and its size says how loud it is, not how deep it sits in the
  outline. `PageTitle` is what the page is, once per page. `LeadTitle` names what stands for the page,
  such as a sheet or the state an order is in. `PartTitle` names a part, a panel or a list, and
  `SubTitle` a group inside one or an item of a list. `ReadingTitle` is the title of a public page
  that is read rather than worked in. In Corten they are classes from `platform::heading`. The
  landing and Browse headlines are the brand's voice and keep a size of their own, so the guard's
  count of page-sized headings goes down but never reaches zero.
- A page's head is one part everywhere: an `Eyebrow` that says which area the page belongs to and
  never repeats the title, the title, and one short line on what the page is for, in a `HeadStack`.
  Its actions sit beside it in a `HeadRow` and drop below it on a phone; the guard refuses them inside
  the `HeadStack`. A work page's head has no icon, picture or box of its own.
- A page opened from another starts its head with the way back: a `BackLink` that names the page above
  it ("Back to listings"), in the eyebrow's place. It is never one of the page's action buttons, and it
  is not repeated at the end of the page. A step inside a flow keeps its own Back button beside the
  button that goes on.
- What someone types in or picks from is one field in every app: one box, one focus ring, one error
  border, and one thin arrow on a select. In Corten `page_canvas.css` draws it for every bare
  `input`, `select` and `textarea`; a unit or a glyph inside the box is a `UnitBox` or a `SearchBox`.
  A page gives a field its place and width, and its size only through `--control-height` and
  `--control-font-size`. `check:corten-paint-drift` refuses a page that draws its own.
- Keep catalog identity exact: game, set, printed number, condition, and grading data stay
  distinct. Do not merge catalog art, an estimate, and a delivered total into one figure.
- Use status words such as `estimated`, `exact`, `unavailable`, `coming`, and `draft` when the
  underlying state requires them. Never turn missing data into zero.
- Count in whole words. Give a sentence both forms ("1 result", "3 results") or put the count after a
  plural label ("Results: 3"). `check:corten-paint-drift` refuses "result(s)".
- Muted text is still read: hints, captions, and unselected choices. Primary, secondary, and muted
  text keep 4.5:1 on every surface in both color modes, and `text-status-contrast.test.ts` measures
  it. Use the disabled tone only for controls that cannot be used.

## Imagery And Claims

- Marketplace product imagery comes from promoted Catalog Product Asset Sets on the configured
  first-party asset origin. Render the source unchanged with `object-fit: contain`. A card's corners,
  as round as the real card's, are in the picture itself, so no page adds a radius to it.
- An item offered beside others is one tile everywhere: its picture on a plain stage, its title, what
  tells it apart, then its price. In Corten that is `ItemTile`, in an `ItemShelf` or an `ItemGrid`.
  The stage has one color for every item. A tint that changes from tile to tile says something about
  the item that is not true.
- The title is a tile's link. A second "View item" under it says nothing new. Search results
  also carry actions; those are `outline` or `ghost`, since every result has them.
- Marketing examples may use only approved, credited, same-origin media. Keep publisher credits
  and the independent-marketplace notice with the image; never imply endorsement.
- Never hard-code provider URLs, copy seller photos into marketing assets, or use a stale face as
  a fallback for an unavailable item.
- Present capability in the tense it has earned. “Coming” and “draft” are product states, not
  decorative hedges.

## Responsive And Accessible Behavior

- Design from the 320px phone rail upward. Preserve a readable heading, a 44px target, and a
  no-script path for every primary action.
- Let controls wrap before copy becomes unreadable. Keep tables, totals, and comparison labels
  associated with their headings at every width.
- Motion is press feedback or orientation, never required for comprehension. Respect the system
  reduced-motion preference and the account appearance choice.
- Use native headings, landmarks, labels, fieldsets, and links. A semantic surface must not
  replace an accessible name, focus target, or error announcement.

## Applying The Contract

Before adding a new visual treatment, ask which role and which evidence it represents. If no role
fits, update this contract and the design-system implementation together. The Corten implementation
is `deployables/corten-pilot/platform/src/surface.rs`; React consumers use the canonical `Surface`
primitive documented in the component index.

The public landing page, discovery feature, cart overview, seller desk queue, and operations queue
are the reference compositions. New screens should reuse their role vocabulary and regression
assertions rather than adding page-local paint.
