#!/usr/bin/env bash
# Checks one Terraform root for a pull request and plans it from empty local state, so nothing
# remote is read. Works on a copy: the plan is saved as
# $RUNNER_TEMP/offline-plan/<root>/tfplan.
# Usage: bash scripts/terraform-offline-plan.sh <root> [terraform plan arguments]
set -euo pipefail

root="${1:?Name the Terraform root to plan.}"
shift
copy="${RUNNER_TEMP:?}/offline-plan"
mkdir -p "$copy/infrastructure/observability"
# The observability root also reads the stack files in infrastructure/observability.
cp -R infrastructure/digitalocean "$copy/infrastructure/"
cp -R infrastructure/observability/stack "$copy/infrastructure/observability/"
cd "$copy/$root"

# Terraform merges a file with this ending over the root, which replaces its remote backend.
printf 'terraform {\n  backend "local" {}\n}\n' > offline_override.tf

terraform init
terraform fmt -check -recursive
terraform validate
terraform plan -refresh=false -lock=false -out=tfplan "$@"
