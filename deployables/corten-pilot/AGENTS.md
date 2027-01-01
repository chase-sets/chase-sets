# Working on corten-pilot

This is the Corten pilot (README.md): a Cargo workspace of Chase Sets screens ported to Corten,
in front of the platform API: `admin/`, `marketplace/` and `public/` (each screen an `App::area`
with its own stylesheet and the caller its routes module names) and `platform/`, the library they
share.

Owner: Todd Skelton. These apps serve production. The Corten port task owns the pilot's shared and deploy pieces. Product lanes may
change its screens, such as the marketplace seller routes, in their own PRs by the rules below,
with the port task as a reviewer. Coordinate with the port task before changing the Corten pin or
`Cargo.lock`, the `Dockerfile.corten-*` images or the root `.dockerignore`, `workarounds/`,
anything in `platform/` that other screens depend on, `route_parity.rs`, the deploy and Helm
wiring, or the kept browser spec lists in the staging advisory workflow. Platform PR's Corten
Pilot Check is required when selected by `scripts/change-scope.mjs`; the separate
`corten-pilot.yml` workflow repeats it on main. A lane whose change elsewhere makes the check fail
notes it on its PR and coordinates the fix with the port task.

Staging and production serve the `admin-corten`, `marketplace-corten` and `public-corten` workloads
from separate `Dockerfile.corten-*` images. The root `.dockerignore` excludes the pilot from the
platform build context except for the sources read by the Privacy publication build. The runtime
stage copies those sources into an image layer and removes them in a later layer. They are absent
from the running container's filesystem but remain in the earlier image layer. Do not add a
`Dockerfile` here: these apps use the root Corten image definitions.

Business rules stay in the platform API; the pilot checks only the shape of what it sends. A gap another
Corten app would hit goes to Corten (one issue per gap, with a repro in one of its `examples/`
apps); a workaround here links to it, and each workaround the pilot keeps is one file in
`workarounds/open/` or `workarounds/cited/` (README.md, "Open workarounds"), deleted when it is
retired. Move the Corten pin in `Cargo.toml` forward to Corten's latest
`main` whenever it moves, in its own commit that says why. Run `node --import tsx deployables/corten-pilot/scripts/export.mjs`
before building (it writes two files that are not committed) and with `--check` after changing
text, nav or tokens the pilot exports.

A Corten app: Rust renders every page with `html!`; the browser gets HTML, a small runtime and
the handler scripts next to components. Run `corten dev` inside the app's directory while
working (it does not rebuild for an edit in `platform/`; save a file in the app) and
`corten check` at the workspace root before you finish. The repo's Prettier also formats the
pilot's CSS, scripts and hand-written JSON (the root Static Source Checks run it on every PR):
run `pnpm exec prettier --write` on the files you changed. The export's JSON output is in
`.prettierignore`, since `--check` compares it byte for byte.

For recipes (pages, forms with validation, handlers, live data, styles, tests), use the Corten
skill: https://github.com/todd-skelton/corten/tree/main/skills/corten. Install it with your
agent's skill installer, or read it there.

1. Pages are handlers that return `req.page(html! { <Layout ..>..</Layout> })`: the document,
   its title and its head are components (`views::Layout`). Markup lives in `html!` in Rust, never
   in strings. A piece of markup used twice is a `#[component]`.
2. A form that updates part of a page has `data-patch`; its handler answers `req.patch(view)`
   when `req.mode == Mode::Action` and the whole page otherwise, so it works without JavaScript.
   Each patched element has an `id`, and the page renders the same component.
3. URLs are `#[derive(Route)]` types (`href={Home}`, `Router::new().route(Home::PATH, ..)`,
   `req.redirect(&Home)`) and field names come from `#[derive(Fields)]` (`Form::FIELDS.name`);
   neither is ever typed as a string.
4. Behavior in the browser is a `#[component(js)]`: `snake_name.js` next to it exports plain
   functions with JSDoc types, and the markup calls them with the elements and values they use:
   `let (save, dialog) = refs();`, `ref={save}`, `on:click={js::confirm(event, dialog)}`.
   `event`, `target`, `signal` and `scope` are the browser's. A wrong element type or a missing
   function is a compile error. Scripts add behavior to server-rendered markup; they do not
   build HTML, and user-facing text stays in the Rust views.
5. A component's styles are `snake_name.css` next to it, with `#[component(css)]`: every rule starts at one of the file's classes, and the markup names them
   as constants, `class={Title}`, never as strings. `static/style.css` is only element defaults
   and the shell. List every component with a script or stylesheet once: in `App::components` when
   pages outside one area render it (the frame, the tokens), else in its area's `.components`.
6. Everything works without JavaScript: links are links and forms post.
