# Progressive Disclosure

A screen leads with the facts and the action most people need. What only some visits need goes behind
its title, in a `Fold` (`deployables/corten-pilot/platform/src/fold.rs`). Do not add another `<details>`
with a look of its own, a show and hide button, or an explanation that appears only under a pointer.

## What Stays Visible

Never fold away:

- item identity, condition, availability and quantity;
- price, fees, shipping, tax, discounts, wallet credit and the final total;
- who the other account is, its reputation, and order protection;
- when and how it ships or arrives;
- the current status, a blocking error and the way out of it;
- the filters that shape the list, and which of them are set;
- the primary action.

If hiding a fact would make the rest of the screen misleading, it stays in view and only the longer
explanation is folded.

## What Can Be Disclosed

- limits on a listing: per order, per day, per customer;
- secondary fields of a form, and forms that add to a list;
- history, audit trails and details support may ask for;
- the longer version of a policy whose plain sentence is in view;
- setup that rarely changes after the first time.

## How A Fold Behaves

- Its title names what is inside. Its note says what it holds now: "2 references", "No limits set".
- If what is inside changes the price, the margin, who may buy, or what someone commits to, the note says
  its current effect.
- It is drawn open when somebody has to act on what is inside, such as a form that was refused.
- An empty list or a single value is not folded: say it in plain view.
- The button that adds to a list stays outside the list's fold.
- What it holds is in the page either way, so it works without a script.
