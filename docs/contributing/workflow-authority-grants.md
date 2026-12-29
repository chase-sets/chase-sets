# Workflow secret grants

Every secret a workflow step reads needs a reviewed grant, kept next to the job that owns it in
`.github/authority/<workflow>/<job>.json`. The file names each step, and under it each secret with the purpose it is
read for:

```json
{
  "name:Deploy the release": {
    "DIGITALOCEAN_ACCESS_TOKEN": "digitalocean-ops"
  }
}
```

A step is `uses:<action>` when it calls an action, otherwise `name:<step name>`, or `step:<position>` when it has
neither. A second step with the same name or action ends in `#2`, a third in `#3`. A secret read outside the steps is
granted under `job`, and one passed to a reusable workflow under `uses:<workflow>`. One grant covers every use of its
secret in that step. The purposes are listed in `scripts/managed-postgres-authority-sources.mjs`.

`pnpm run check:managed-postgres-authority` compares the grants with the workflows. It refuses a secret without a
grant, a grant whose secret is no longer read, and a grant file that names no existing workflow or job. Only files
known to Git count, so add a new file with `git add` before you run it.

A grant declares a use; it does not make it acceptable. The guard still refuses a secret in workflow or job
`env`, outside the jobs it lists with a reason, and a secret in a pull request workflow outside the image build
and the preview deploy. `GITHUB_TOKEN` may be used in all those places, but still needs a grant. Put a secret in the `env` of the step that reads it.
