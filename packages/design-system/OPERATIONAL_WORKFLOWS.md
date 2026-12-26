# Operational Workflow Patterns

Operational workflows are focused task surfaces for completing real work with low error tolerance: reconciling records, reviewing exceptions, and similar operations.

## Workflow Modules

Use `WorkflowModule` for dense admin workbench sections that combine a title, status, summary facts, tables, and scoped actions.

- Keep the `title` short and specific to the operator task.
- Put workflow state in `status`; pass an existing status pill or badge instead of inventing new chrome.
- Put only scoped module actions in `actions`.
- Use `WorkflowActionBar` for action rows inside a module when the controls depend on the module content.
- Use `headingLevel={3}` when modules sit under a page or workbench summary heading.

## Readiness Checklists

Use `WorkflowReadinessChecklist` for activation gates, fixture coverage, diagnostics, and other pass/block/pending checks.

- Each row should describe one actionable gate.
- Use `statusLabel` for the visible operator state, such as Passed, Blocked, Warning, or Pending.
- Put identifiers, paths, and compact evidence chips in `meta`.
- Put one row-specific remediation action in `action` when it is available.
- Keep the underlying diagnostic or evidence tables nearby when operators need sortable or comparable detail.
