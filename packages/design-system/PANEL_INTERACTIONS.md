# Panel Interaction Patterns

Where a list, a form or a question goes when it is not simply part of the page. The parts named here
are the Corten platform's, in `deployables/corten-pilot/platform/src`.

## Decision Tree

Take the first line that fits:

1. The person is going somewhere else. Use a link: the shared navigation, or a link in the page.
2. Most visits need it. Draw it in the page, in plain view.
3. The work is long, has steps, or is high stakes: checkout, the shipping run, matching an import,
   receiving stock, setup. Give it a page of its own, with its own address.
4. A person must answer before something that cannot be undone, or wants the full record behind one named
   fact, such as a catalog reference. Use a `Dialog`.
5. It is a short form or a list on this page that most visits do not need. Put it in a `Fold`, by the
   rules in [Progressive Disclosure](./PROGRESSIVE_DISCLOSURE.md).
6. The person works through one record, or sets filters, and needs to see the list behind it. Use a
   `Sheet`.
7. It is a side column's total that a phone has no room for. Use `PhoneSummary`.

Do not add another kind of panel in a page. If none of these fits, change this document and the
platform's part together.

## The Parts

| Part | Use for | Do not use for |
| --- | --- | --- |
| `Fold` | An optional form, a long list, history | A blocking problem, a price, one value |
| `Sheet` | Filters on a phone, one record beside its list, a short edit | Navigation between pages on a desktop, a task with steps |
| `Dialog` | One question with the button that answers it, or one record a fact names | A long form, a message that needs no answer, a fact people need to decide |
| `PhoneSummary` | The total and its parts above a form on a phone | Anything the page does not repeat in its side column |

## Rules

- **Without a script.** Each part is a native `<details>` or `<dialog>`, and what it does is a link or a
  posted form. A page whose question is a dialog also works when the form is posted without it: the
  server checks, and asks again where it has to.
- **A refusal stays in sight.** A form the server refused comes back open, with what the person typed,
  the reason beside it, and focus on the reason or on the field.
- **One at a time.** A panel does not open another panel. The one exception is a dialog that asks about
  an action in the sheet it was pressed in.
- **A name.** The heading says what is inside: "Filters", "Remove this address?". A sheet or dialog is
  named by its heading, and its close button says "Close" or "Cancel".
- **Focus.** It moves into a sheet or a dialog when it opens and goes back to the control that opened it.
  Escape closes it, and what was typed is still there when it is opened again.
- **One place scrolls.** The panel scrolls, not a list inside it. The header stays in view.
- **Phones.** Controls are at least 44px, and nothing sits under the phone's navigation or its safe area.
- **Outside the panel.** Filters that are set, rows that are chosen and changes not yet saved stay visible
  after the panel is closed.
- **Red** is for the button in the dialog that does what cannot be undone, not for the one that opens it.

Loading, empty and refused states are part of the panel, not a later addition. Look at each one at 320px
and with reduced motion before calling the work done.
