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

FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS rust-toolchain

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl musl-tools pkg-config \
  && rm -rf /var/lib/apt/lists/*

ENV CARGO_HOME=/usr/local/cargo
ENV RUSTUP_HOME=/usr/local/rustup
ENV PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o /tmp/rustup-init.sh \
  && sh /tmp/rustup-init.sh -y --profile minimal --default-toolchain 1.93.1 --target "$(uname -m)-unknown-linux-musl" \
  && rm /tmp/rustup-init.sh

FROM rust-toolchain AS category-host-sources

# Project the platform worker's native crate and its Cargo path-dependency closure out of the
# context, file for file (scripts/native-host-sources.mjs). This reruns whenever a mounted root
# changes, but its output only changes when those crates do, so the host build below stays cached
# across unrelated changes and its build id digests nothing else. A path dependency outside these
# roots fails the projection until it is mounted here.
RUN --network=none \
  --mount=type=bind,source=scripts/native-host-sources.mjs,target=/context/scripts/native-host-sources.mjs \
  --mount=type=bind,source=bounded-contexts,target=/context/bounded-contexts \
  --mount=type=bind,source=infrastructure,target=/context/infrastructure \
  --mount=type=bind,source=deployables/platform-worker/native,target=/context/deployables/platform-worker/native \
  node /context/scripts/native-host-sources.mjs /context /out

FROM rust-toolchain AS category-host

# The native Discovery projection host (category, and search when configured) the
# platform worker can delegate to. Each projection stays unused until the
# worker's selector enables it.
COPY --from=category-host-sources /out/ /src/

# Pull request, merge group and compose checks pass 0: they check that the host builds, links and starts,
# and optimising it is most of their time. Release and preview images leave it empty and use Cargo.toml.
ARG NATIVE_HOST_OPT_LEVEL=""

WORKDIR /src/deployables/platform-worker/native
# The build id digests exactly these sources and how they are built (toolchain,
# target, features, linker flags and C toolchain; any input that fails aborts), so the host attests the binary it
# runs. The worker reads it from the image, never from deploy configuration. Native
# Crate Tests run its tests; build output never stays in a cached layer.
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
    if [ -n "$NATIVE_HOST_OPT_LEVEL" ]; then set -- "$@" --config "profile.release.opt-level=$NATIVE_HOST_OPT_LEVEL"; fi; \
    sources="$(cd /src && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)"; \
    toolchain="$(rustc -vV && cargo -V && musl-gcc -dumpfullversion)"; \
    cdeps="$(dpkg-query -W -f '${Package} ${Version}\n' build-essential musl-tools musl-dev gcc-12 libc6-dev)"; \
    build="src-$(printf '%s\n' "$sources" "$toolchain" "$cdeps" "$target" "$*" "$rustflags" | sha256sum | cut -c1-40)"; \
    export "CARGO_TARGET_${target_env}_LINKER=$linker" \
      "CARGO_TARGET_${target_env}_RUSTFLAGS=$rustflags" \
      "CC_${cc_env}=musl-gcc" \
      "CHASE_SETS_BUILD_ID=$build"; \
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

# Without its configuration the host binds nothing, exits 1 and says only that.
RUN --network=none set -eu; \
    status=0; \
    env -i /out/discovery-projections > /tmp/category-out 2> /tmp/category-err || status="$?"; \
    test "$status" -eq 1; \
    test ! -s /tmp/category-out; \
    test "$(cat /tmp/category-err)" = '{"level":"error","type":"native-host.failed","text":"configuration","missed":0}'

FROM rust-toolchain AS picture-maker

# The native host runs this program for each picture a Catalog promotion keeps. It loads the libvips
# that sharp ships for glibc, so unlike the hosts it is linked for the libc of the runtime stage.
COPY bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker/ /src/bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker/

WORKDIR /src/bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    set -eu; \
    cargo build --release --locked; \
    install -D -m 0555 target/release/chase-sets-catalog-picture-maker /out/chase-sets-catalog-picture-maker; \
    rm -rf target

# Without a library it exits 2 and says nothing.
RUN --network=none set -eu; \
    status=0; \
    env -i /out/chase-sets-catalog-picture-maker > /tmp/maker-out 2> /tmp/maker-err || status="$?"; \
    test "$status" -eq 2; \
    test ! -s /tmp/maker-out; \
    test ! -s /tmp/maker-err

FROM rust-toolchain AS api-host-sources

# The same projection for the platform API's native crate.
RUN --network=none \
  --mount=type=bind,source=scripts/native-host-sources.mjs,target=/context/scripts/native-host-sources.mjs \
  --mount=type=bind,source=bounded-contexts,target=/context/bounded-contexts \
  --mount=type=bind,source=infrastructure,target=/context/infrastructure \
  --mount=type=bind,source=deployables/platform-api/native,target=/context/deployables/platform-api/native \
  node /context/scripts/native-host-sources.mjs /context /out deployables/platform-api/native

FROM rust-toolchain AS api-host

# The platform API's native host. It depends on the pinned Corten revision, and Cargo's built-in Git
# client takes more than twice as long to fetch it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*
ENV CARGO_NET_GIT_FETCH_WITH_CLI=true

COPY --from=api-host-sources /out/ /src/

# As for the worker's host, whose Cargo.toml keeps the two crates that hash a database password at 3.
ARG NATIVE_HOST_OPT_LEVEL=""

WORKDIR /src/deployables/platform-api/native
# Native Crate Tests run its tests: they read the TypeScript it answers for, which is not projected.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    set -eu; \
    target="$(uname -m)-unknown-linux-musl"; \
    target_env="$(printf '%s' "$target" | tr '[:lower:]-' '[:upper:]_')"; \
    cc_env="$(printf '%s' "$target" | tr -- '-' '_')"; \
    host="$(rustc -vV | sed -n 's/^host: //p')"; \
    linker="$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld"; \
    test -x "$linker"; \
    set -- --release --locked --target "$target" --bin chase-sets-platform-api; \
    if [ -n "$NATIVE_HOST_OPT_LEVEL" ]; then \
      set -- "$@" --config "profile.release.opt-level=$NATIVE_HOST_OPT_LEVEL" \
        --config profile.release.package.postgres-protocol.opt-level=3 --config profile.release.package.sha2.opt-level=3; \
    fi; \
    env "CARGO_TARGET_${target_env}_LINKER=$linker" \
      "CARGO_TARGET_${target_env}_RUSTFLAGS=-C linker-flavor=ld.lld -C link-self-contained=yes" \
      "CC_${cc_env}=musl-gcc" \
      cargo build "$@"; \
    install -D -m 0555 "target/$target/release/chase-sets-platform-api" /out/chase-sets-platform-api; \
    readelf -l /out/chase-sets-platform-api > /tmp/api-program-headers; \
    readelf -d /out/chase-sets-platform-api > /tmp/api-dynamic-entries; \
    dynamic=0; \
    if grep INTERP /tmp/api-program-headers >&2; then dynamic=1; fi; \
    if grep NEEDED /tmp/api-dynamic-entries >&2; then dynamic=1; fi; \
    test "$dynamic" -eq 0; \
    rm -rf target

# Without its configuration the host names what is missing, exits 1 and binds nothing.
RUN --network=none set -eu; \
    status=0; \
    env -i /out/chase-sets-platform-api > /tmp/api-out 2> /tmp/api-err || status="$?"; \
    test "$status" -eq 1; \
    test ! -s /tmp/api-out; \
    grep -q PLATFORM_API_UPSTREAM /tmp/api-err

# Only the native hosts, copied exactly as the runtime stage copies them: a cache of this stage lets a
# fresh builder skip compiling them (.github/workflows/native-host-image-cache.yml).
FROM scratch AS native-hosts
COPY --link --from=category-host /out/discovery-projections /usr/local/bin/chase-sets-discovery-projections
COPY --link --from=category-host /out/discovery-projections.build /usr/local/share/chase-sets/discovery-projections.build
COPY --link --from=picture-maker /out/chase-sets-catalog-picture-maker /usr/local/bin/chase-sets-catalog-picture-maker
COPY --link --from=api-host /out/chase-sets-platform-api /usr/local/bin/chase-sets-platform-api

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
  && pnpm --filter @chase-sets/app-platform-worker run build \
  && pnpm --filter @chase-sets/app-platform-api run export-schema /app/schema.json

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
# Every database's schema as this image's bootstrap applies it, for the native host's schema-look.
COPY --from=build /app/schema.json /usr/local/share/chase-sets/schema.json
# --link keeps these layers independent of the source layers above, so a release can reuse the
# hosts from the previous release's image instead of compiling them again.
COPY --link --from=category-host /out/discovery-projections /usr/local/bin/chase-sets-discovery-projections
COPY --link --from=category-host /out/discovery-projections.build /usr/local/share/chase-sets/discovery-projections.build
COPY --link --from=picture-maker /out/chase-sets-catalog-picture-maker /usr/local/bin/chase-sets-catalog-picture-maker
COPY --link --from=api-host /out/chase-sets-platform-api /usr/local/bin/chase-sets-platform-api
COPY --chown=node:node scripts/discovery-search-identity-terms-populate.mjs ./scripts/discovery-search-identity-terms-populate.mjs

RUN find contracts infrastructure packages bounded-contexts deployables \
    -type d \( -name __tests__ -o -name tests -o -name e2e -o -name coverage -o -name .turbo \) -prune -exec rm -rf {} + \
  && find contracts infrastructure packages bounded-contexts deployables \
    -type f \( -name "*.test.*" -o -name "*.spec.*" -o -name "vitest.config.*" \) -delete \
  && find deployables packages bounded-contexts contracts infrastructure \
    -type f \( -name "vite.config.*" -o -name "react-router.config.*" \) -delete \
  && rm -rf deployables/corten-pilot deployables/platform-worker/native deployables/platform-api/native \
  && find infrastructure bounded-contexts -type f \( -name "*.rs" -o -name Cargo.toml -o -name Cargo.lock \) -delete

ENV NODE_ENV=production

# The next release reads its revocation status through this bundle, so one that cannot start here
# would refuse that release. --support opens no connection.
RUN cd deployables/platform-api \
  && support="$(node --enable-source-maps dist/activate-agent-grant-revocation.js --support)" \
  && echo "$support" | grep -x '{"supportVersion":[0-9][0-9]*}'

# The picture maker gets the very libvips sharp loads, at a path that does not name a version. It
# must make the bytes sharp makes: another hash would record every picture as a new one.
RUN --network=none node --input-type=module - <<'PICTURE_MAKER_ASSERT'
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";

const fromCatalog = createRequire("/app/bounded-contexts/catalog/package.json");
const fromSharp = createRequire(fromCatalog.resolve("sharp"));
const library = "/app/lib/libvips-cpp.so";
mkdirSync("/app/lib");
symlinkSync(fromSharp.resolve(`@img/sharp-libvips-linux-${process.arch}/binary`), library);

const sharp = fromCatalog("sharp");
const [width, height] = [66, 92];
const pixels = Buffer.from(Array.from({ length: width * height * 3 }, (_, at) => (at * 7 + (at >> 5)) % 251));
const picture = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
const asked = JSON.stringify({ encoded: false, corner: null, held: [] });
const made = spawnSync("/usr/local/bin/chase-sets-catalog-picture-maker", [library], {
  env: {},
  input: Buffer.concat([Buffer.from(`${asked}\n`), picture]),
  maxBuffer: 1 << 24,
});
assert.equal(made.status, 0, made.stderr?.toString());
const end = made.stdout.indexOf("\n");
const told = JSON.parse(made.stdout.subarray(0, end));
const kept = await sharp(picture).webp({ quality: 100 }).toBuffer();
assert.equal(told.hash, createHash("sha256").update(kept).digest("hex"));
assert.ok(made.stdout.subarray(end + 1, end + 1 + kept.length).equals(kept));
assert.equal(told.sizes.length, 6);
console.log("Picture maker image assertion passed");
PICTURE_MAKER_ASSERT

RUN --mount=type=bind,source=scripts/discovery-search-identity-terms-populate.mjs,target=/build-input/scripts/discovery-search-identity-terms-populate.mjs \
    node --experimental-import-meta-resolve --input-type=module - /build-input <<'POPULATION_IMAGE_ASSERT'
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entrypoint = "scripts/discovery-search-identity-terms-populate.mjs";
const shippedFiles = readdirSync("scripts", { recursive: true })
  .filter((name) => statSync(resolve("scripts", name)).isFile())
  .map((name) => `scripts/${name.replaceAll("\\", "/")}`);
assert.deepEqual(shippedFiles, [entrypoint], "Only the population command may ship under scripts");
const content = readFileSync(entrypoint);
assert.ok(content.equals(readFileSync(resolve(process.argv[2], entrypoint))), `${entrypoint}: build input differs`);
if (process.getuid) assert.equal(statSync(entrypoint).uid, process.getuid(), `${entrypoint}: must be owned by node`);
console.log(`Population image asset ${entrypoint} sha256=${createHash("sha256").update(content).digest("hex")}`);

const entrypointUrl = pathToFileURL(resolve(entrypoint));
const command = await import(entrypointUrl);
assert.equal(typeof command.parseIdentityTermsPopulationOptions, "function");
assert.equal(typeof command.runIdentityTermsPopulation, "function");
assert.equal(typeof command.createIdentityTermsPopulationPools, "function");
const resolverUrl = new URL("../infrastructure/platform-runtime/typescript-resolver.mjs", entrypointUrl);
const resolver = await import(resolverUrl);
assert.equal(typeof resolver.resolve, "function");
register(resolverUrl);
// Importing the command loaded its static imports. The modules it loads later are read from its own source.
const roots = new Set([...content.toString("utf8").matchAll(/\bimport\(\s*["']([^"']+)["']/g)].map(([, specifier]) => specifier));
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
console.log(`Population image native import assertion passed (${roots.size} modules it loads later; no main or connections)`);
POPULATION_IMAGE_ASSERT

EXPOSE 8080

CMD ["pnpm", "--filter", "@chase-sets/app-platform-api", "run", "start:production"]
