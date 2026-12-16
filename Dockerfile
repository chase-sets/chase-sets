# syntax=ghcr.io/chase-sets/ci-mirror-dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS manifests

WORKDIR /app

# Collect only the workspace package manifests so the dependency layer below is
# keyed on manifest content, not on source files. This stage re-runs on every
# commit, but its output only changes when a package.json changes, so the
# downstream COPY --from stays cache-stable across source-only changes.
COPY . .
RUN mkdir /manifests \
  && find . -mindepth 3 -maxdepth 3 -name package.json | tar -cf - -T - | tar -xf - -C /manifests

FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS category-host

# The native Discovery projection host (category, and search when configured) the
# platform worker can delegate to. Each projection stays unused until the
# worker's selector enables it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl musl-tools pkg-config \
  && rm -rf /var/lib/apt/lists/*

ENV CARGO_HOME=/usr/local/cargo
ENV RUSTUP_HOME=/usr/local/rustup
ENV PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o /tmp/rustup-init.sh \
  && sh /tmp/rustup-init.sh -y --profile minimal --default-toolchain 1.93.1 --target "$(uname -m)-unknown-linux-musl" \
  && rm /tmp/rustup-init.sh

WORKDIR /src
COPY bounded-contexts/discovery/features/categories/read-model/category-projection-backend/ bounded-contexts/discovery/features/categories/read-model/category-projection-backend/
COPY bounded-contexts/discovery/features/categories/read-model/category-projection-runner/ bounded-contexts/discovery/features/categories/read-model/category-projection-runner/
COPY bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-projection/ bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-projection/
COPY bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-runner/ bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-runner/
COPY bounded-contexts/discovery/features/search/read-model/search-projection-backend/ bounded-contexts/discovery/features/search/read-model/search-projection-backend/
COPY bounded-contexts/discovery/features/search/read-model/search-projection-runner/ bounded-contexts/discovery/features/search/read-model/search-projection-runner/
COPY bounded-contexts/discovery/support/runtime-support/slug-backend/ bounded-contexts/discovery/support/runtime-support/slug-backend/
COPY bounded-contexts/identity/features/founders-cohort/read-model/founders-cohort-worker/ bounded-contexts/identity/features/founders-cohort/read-model/founders-cohort-worker/
COPY bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-projection/ bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-projection/
COPY bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner/ bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner/
COPY infrastructure/bounded-context-runtime/native/ infrastructure/bounded-context-runtime/native/
COPY infrastructure/bounded-context-runtime/native-projection-runner/ infrastructure/bounded-context-runtime/native-projection-runner/
COPY infrastructure/event-core-postgres/native/ infrastructure/event-core-postgres/native/
COPY infrastructure/event-core-postgres/native-read-model/ infrastructure/event-core-postgres/native-read-model/
COPY infrastructure/platform-runtime/native/ infrastructure/platform-runtime/native/
COPY deployables/platform-worker/native/ deployables/platform-worker/native/

WORKDIR /src/deployables/platform-worker/native
# The build id digests exactly these sources and how they are built (toolchain,
# target, features, linker flags and C toolchain; any input that fails aborts), so the host attests the binary it
# runs. The worker reads it from the image, never from deploy configuration. The
# host ships only if its tests pass; build output never stays in a cached layer.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    set -eu; \
    target="$(uname -m)-unknown-linux-musl"; \
    target_env="$(printf '%s' "$target" | tr '[:lower:]-' '[:upper:]_')"; \
    cc_env="$(printf '%s' "$target" | tr -- '-' '_')"; \
    host="$(rustc -vV | sed -n 's/^host: //p')"; \
    linker="$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld"; \
    test -x "$linker"; \
    rustflags="-C linker-flavor=ld.lld -C link-self-contained=yes"; \
    set -- --release --locked --target "$target" --features discovery-projections --bin discovery-projections; \
    sources="$(cd /src && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)"; \
    toolchain="$(rustc -vV && cargo -V && musl-gcc -dumpfullversion)"; \
    cdeps="$(dpkg-query -W -f '${Package} ${Version}\n' build-essential musl-tools musl-dev gcc-12 libc6-dev)"; \
    build="src-$(printf '%s\n' "$sources" "$toolchain" "$cdeps" "$target" "$*" "$rustflags" | sha256sum | cut -c1-40)"; \
    export "CARGO_TARGET_${target_env}_LINKER=$linker" \
      "CARGO_TARGET_${target_env}_RUSTFLAGS=$rustflags" \
      "CC_${cc_env}=musl-gcc" \
      "CHASE_SETS_BUILD_ID=$build"; \
    cargo test "$@"; \
    cargo build "$@"; \
    install -D -m 0555 "target/$target/release/discovery-projections" /out/discovery-projections; \
    printf '%s\n' "$build" > /out/discovery-projections.build; \
    readelf -l /out/discovery-projections > /tmp/category-program-headers; \
    readelf -d /out/discovery-projections > /tmp/category-dynamic-entries; \
    dynamic=0; \
    if grep INTERP /tmp/category-program-headers >&2; then dynamic=1; fi; \
    if grep NEEDED /tmp/category-dynamic-entries >&2; then dynamic=1; fi; \
    test "$dynamic" -eq 0; \
    grep -aq "$build" /out/discovery-projections; \
    rm -rf target

# Without its configuration the host exits 1 silently and binds nothing.
RUN --network=none set -eu; \
    status=0; \
    env -i /out/discovery-projections > /tmp/category-out 2> /tmp/category-err || status="$?"; \
    test "$status" -eq 1; \
    test ! -s /tmp/category-out; \
    test ! -s /tmp/category-err

FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS build

WORKDIR /app

RUN npm install -g pnpm@11.0.9

# Dependency layer: only lockfile, workspace config, or package manifest
# changes invalidate this full pnpm install, so source-only changes reuse it
# from cache. This must stay a real `pnpm install` (not `pnpm fetch`): an
# install over a fetch-seeded virtual store emits bin shims without the
# NODE_PATH preamble that exposes pnpm's hoisted node_modules/.pnpm/node_modules
# directory, which broke sharp's platform binary resolution at runtime
# (issue #1417).
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY --chown=node:node --from=manifests /manifests ./
RUN pnpm install --frozen-lockfile

COPY --chown=node:node tsconfig.json tsconfig.base.json tsconfig.vitest.json tailwind.config.ts ./
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node contracts ./contracts
COPY --chown=node:node infrastructure ./infrastructure
COPY --chown=node:node packages ./packages
COPY --chown=node:node bounded-contexts ./bounded-contexts
COPY --chown=node:node deployables ./deployables

RUN pnpm --filter @chase-sets/app-agent-apps run build \
  && pnpm --filter @chase-sets/app-platform-api run build \
  && pnpm --filter @chase-sets/app-platform-worker run build

FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS runtime

WORKDIR /app

RUN npm install -g pnpm@11.0.9 \
  && chown node:node /app

ENV HOME=/home/node

USER node

COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY --chown=node:node --from=manifests /manifests ./
RUN pnpm install --frozen-lockfile --prod

COPY --chown=node:node tsconfig.json tsconfig.base.json tsconfig.vitest.json ./
COPY --chown=node:node contracts ./contracts
COPY --chown=node:node infrastructure ./infrastructure
COPY --chown=node:node packages ./packages
COPY --chown=node:node bounded-contexts ./bounded-contexts
COPY --chown=node:node deployables ./deployables
COPY --chown=node:node --from=build /app/deployables/agent-apps/build ./deployables/agent-apps/build
COPY --chown=node:node --from=build /app/deployables/platform-api/dist ./deployables/platform-api/dist
COPY --chown=node:node --from=build /app/deployables/platform-worker/dist ./deployables/platform-worker/dist
COPY --from=category-host /out/discovery-projections /usr/local/bin/chase-sets-discovery-projections
COPY --from=category-host /out/discovery-projections.build /usr/local/share/chase-sets/discovery-projections.build
COPY --chown=node:node scripts/discovery-search-identity-terms-populate.mjs ./scripts/discovery-search-identity-terms-populate.mjs
COPY --chown=node:node scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest ./scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest

RUN find contracts infrastructure packages bounded-contexts deployables \
    -type d \( -name __tests__ -o -name tests -o -name e2e -o -name coverage -o -name .turbo \) -prune -exec rm -rf {} + \
  && find contracts infrastructure packages bounded-contexts deployables \
    -type f \( -name "*.test.*" -o -name "*.spec.*" -o -name "vitest.config.*" \) -delete \
  && find deployables packages bounded-contexts contracts infrastructure \
    -type f \( -name "vite.config.*" -o -name "react-router.config.*" \) -delete \
  && rm -rf deployables/corten-pilot deployables/platform-worker/native \
  && find infrastructure bounded-contexts -type f \( -name "*.rs" -o -name Cargo.toml -o -name Cargo.lock \) -delete

ENV NODE_ENV=production

RUN --mount=type=bind,source=scripts/discovery-search-identity-terms-populate.mjs,target=/build-input/scripts/discovery-search-identity-terms-populate.mjs \
    --mount=type=bind,source=scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest,target=/build-input/scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest \
    node --experimental-import-meta-resolve --input-type=module - /build-input <<'POPULATION_IMAGE_ASSERT'
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entrypoint = "scripts/discovery-search-identity-terms-populate.mjs";
const manifest = "scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest";
const assets = [entrypoint, manifest];
const shippedFiles = readdirSync("scripts", { recursive: true })
  .filter((name) => statSync(resolve("scripts", name)).isFile())
  .map((name) => `scripts/${name.replaceAll("\\", "/")}`);
assert.deepEqual(shippedFiles.sort(), [...assets].sort(), "Only population assets may ship under scripts");
for (const asset of assets) {
  const content = readFileSync(asset);
  assert.ok(content.equals(readFileSync(resolve(process.argv[2], asset))), `${asset}: build input differs`);
  if (process.getuid) assert.equal(statSync(asset).uid, process.getuid(), `${asset}: must be owned by node`);
  console.log(`Population image asset ${asset} sha256=${createHash("sha256").update(content).digest("hex")}`);
}

const entrypointUrl = pathToFileURL(resolve(entrypoint));
const command = await import(entrypointUrl);
assert.equal(typeof command.parseIdentityTermsPopulationOptions, "function");
assert.equal(typeof command.runIdentityTermsPopulation, "function");
assert.equal(typeof command.createIdentityTermsPopulationPools, "function");
const resolverUrl = new URL("../infrastructure/platform-runtime/typescript-resolver.mjs", entrypointUrl);
const resolver = await import(resolverUrl);
assert.equal(typeof resolver.resolve, "function");
register(resolverUrl);
const rows = readFileSync(manifest, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
assert.deepEqual(rows[0], ["caller", entrypoint]);
const roots = [...new Set(rows
  .filter(([kind, field, edge]) => kind === "candidate" && field === "edges" && edge.from === entrypoint)
  .map(([, , edge]) => edge.specifier))];
const modules = new Map();
for (const specifier of roots) {
  modules.set(specifier, await import(import.meta.resolve(specifier, entrypointUrl.href)));
}
for (const [specifier, name] of [
  ["../infrastructure/event-core-postgres/pool.ts", "createPgPool"],
  ["../infrastructure/platform-runtime/worker-lease.ts", "createPostgresWorkerLeasePort"],
  ["../bounded-contexts/discovery/support/runtime-support/search-identity-terms-population.ts", "populateDiscoverySearchIdentityTerms"],
]) {
  assert.equal(typeof modules.get(specifier)?.[name], "function", `${specifier}: missing ${name}`);
}
console.log(`Population image native import assertion passed (${roots.length} manifest caller roots; no main or connections)`);
POPULATION_IMAGE_ASSERT

EXPOSE 8080

CMD ["pnpm", "--filter", "@chase-sets/app-platform-api", "run", "start:production"]
