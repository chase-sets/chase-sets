# Marketplace State Contract

`MarketplaceState` is the shared visual and accessibility contract for route-level `loading`, `empty`, `error`, and `unavailable` states.

## Ownership

- The bounded context supplies domain-specific title, explanation, and recovery actions.
- The design system supplies the state semantics, spacing, tone, and announcement behavior.
- A state renders one primary landmark or live region. Callers must not add a second `aria-live`, autofocus the panel, or imply data that the read did not provide.

## Semantics

- `loading`: polite `status`, `aria-busy="true"`, and a non-blocking spinner. Keep the page usable and do not announce every progress update.
- `empty`: heading-led empty state with an explanation and a safe next action. Empty is not unavailable.
- `error`: assertive alert for a failed read or mutation. The action should retry or take the user to a safe recovery path.
- `unavailable`: warning for a valid response that cannot currently provide the requested data. Do not present it as zero inventory, zero price, or an empty cart.

Use `MarketplaceState` for route-level states and keep row-level validation or status messages local to their owning control.
