#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?}"
: "${GITHUB_OUTPUT:?}"
root="$(mktemp -d "${RUNNER_TEMP}/chase-sets-actionlint.XXXXXXXX")"

export GOENV=off GOWORK=off GOTOOLCHAIN=local CGO_ENABLED=0
export GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org GOVCS='*:off'
export GOPRIVATE= GONOPROXY= GONOSUMDB= GOFLAGS=-modcacherw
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

# Remove this bridge when a released mirror source includes queue support.
curl --disable --fail --silent --show-error --proto '=https' --max-time 30 \
  'https://github.com/rhysd/actionlint/commit/644076a59742c2d1540ebd4686eab3c308f0e562.patch' --output queue.patch
echo '0378db3d77631edba189ecb92159417b0f5ed607d4ca41d370b4bfe1d4eee68f  queue.patch' | sha256sum --check --status
cd source
git apply ../queue.patch
go mod download
go mod verify
GOPROXY=off go build -mod=readonly -trimpath -buildvcs=false -o "${root}/actionlint" ./cmd/actionlint
chmod 755 "${root}/actionlint"
printf 'binary=%s/actionlint\n' "${root}" >> "${GITHUB_OUTPUT}"
