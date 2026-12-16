#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?}"
: "${GITHUB_OUTPUT:?}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(mktemp -d "${RUNNER_TEMP}/chase-sets-actionlint.XXXXXXXX")"

export GOENV=off GOWORK=off GOTOOLCHAIN=local CGO_ENABLED=0
export GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org GOVCS='*:off'
export GOPRIVATE='' GONOPROXY='' GONOSUMDB='' GOFLAGS=-modcacherw
export GOMODCACHE="${root}/modules"
cd "${root}"
module="$(go mod download -json github.com/rhysd/actionlint@v1.7.12)"
if ! jq -e --arg dir "${GOMODCACHE}/github.com/rhysd/actionlint@v1.7.12" '
  .Dir == $dir
  and .Sum == "h1:vQ4GeJN86C0QH+gTUQcs8McmK62OLT3kmakPMtEWYnY="
  and .GoModSum == "h1:krOUhujIsJusovkaYzQ/VNH8PFexjNKqU0q5XI/4w+g="
' <<< "${module}" > /dev/null; then
  echo "Actionlint release source checksum mismatch." >&2
  exit 1
fi
cp -a "${GOMODCACHE}/github.com/rhysd/actionlint@v1.7.12" source

# Remove this bridge when the mirror includes queue support. Pin both inputs
# because the source-only patch uses line numbers against this exact release.
cp "${here}/actionlint-queue.patch" queue.patch
if ! echo '6359efba831c769fcd8887260ad1469e10b723c8d86c4067e4b5e8d9298395f0  queue.patch' | sha256sum --check --status; then
  echo "Actionlint queue patch digest mismatch." >&2
  exit 1
fi
cd source
git apply --unidiff-zero ../queue.patch
go mod download
go mod verify
GOPROXY=off go build -mod=readonly -trimpath -buildvcs=false -o "${root}/actionlint" ./cmd/actionlint
chmod 755 "${root}/actionlint"
printf 'binary=%s/actionlint\n' "${root}" >> "${GITHUB_OUTPUT}"
