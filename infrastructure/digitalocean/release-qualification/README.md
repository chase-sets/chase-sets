# Release Qualification Evidence Terraform

This remote-state root owns one resource: the private, versioned `chase-sets-release-qualification` Space. It held the records of merge qualification, a check of merge-queue candidates that was never enforced and has been removed. Nothing writes to it, and no release reads it.

The root stays until an operator retires the bucket, because the bucket has `prevent_destroy` and its records expire only after 400 days.

## Retire the Bucket

An operator does this once, by hand:

1. Confirm that nobody needs the remaining records.
2. Remove `prevent_destroy` and set `force_destroy = true` in a reviewed change, apply it, then destroy this root.
3. Revoke the bucket's Spaces key, and delete `RELEASE_EVIDENCE_SPACES_ACCESS_ID` and `RELEASE_EVIDENCE_SPACES_SECRET_KEY` from the `merge-gate` and `production` GitHub environments.
4. Remove this directory, its test in `scripts/digitalocean-platform-config.test.mjs`, and both names from `.github/credential-inventory.json`, `.github/workflows/platform-credential-health.yml` and `.github/authority/platform-credential-health/liveness.json`. `scripts/credential-inventory.test.mjs` uses one of them as an example of a production bucket, so give it another.

## Empty the `merge-gate` Environment

Keep the environment itself: `representative-catalog-snapshot.yml` runs in it, with the two `SEED_PACKS_SPACES_*` secrets. The other secrets that `.github/credential-inventory.json` lists for `merge-gate` served the removed check. An operator can delete them from this environment. Afterwards, take `merge-gate` out of their inventory scopes and out of the matching conditions in `platform-credential-health.yml`; until then the inventory has to list them.

## Backend

State lives in the existing Terraform-state Space at the dedicated key `release-qualification/shared.tfstate`:

```sh
cp backend.hcl.example backend.hcl
terraform init -backend-config=backend.hcl
```

`backend.hcl` carries no credentials; supply `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (Terraform automation Spaces key) in the environment for init/plan/apply, plus `TF_VAR_digitalocean_token`, `TF_VAR_spaces_access_id`, and `TF_VAR_spaces_secret_key`.
