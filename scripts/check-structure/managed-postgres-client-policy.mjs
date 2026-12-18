#!/usr/bin/env node
// Managed Postgres client policy inventory.
// Every tracked file (`git ls-files -z --cached`) is read once, assigned a
// grammar from its extension or content, scanned for Postgres client shapes and
// classified. Entrypoints are found by content: workflow jobs, YAML
// `command`/`args` values, Dockerfile instructions and Terraform `local-exec`
// commands. Reachability follows shell text, package scripts, executed path
// strings and the static import graph. An entrypoint holds managed Postgres
// authority when it runs in a pod (runtime Secret URLs), runs Terraform
// `local-exec` (state URLs), or is a workflow job whose steps reach the
// canonical runner URL producer. A direct client reachable from such an
// entrypoint must go through the validated seam; observers and local tools
// without that authority are classified with their execution location. A
// client shape in an unreadable grammar stays INDETERMINATE, and the check
// fails on any INDETERMINATE or unsafe member. No directory walk, basename or
// path vocabulary decides a class.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import { acquireHeavySlot } from "../lib/heavy-slot.mjs";

export const managedPostgresClientPolicyVersion = "managed-postgres-client-policy/v1";
export const managedPostgresClientPolicySource = "git ls-files -z --cached --stage";
export const MANAGED_AUTHORITY = "managed-authority";

const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const GRAMMAR_BY_EXTENSION = new Map([
  ...JS_EXTENSIONS.map((extension) => [extension, "javascript"]),
  [".rs", "rust"],
  [".sh", "shell"],
  [".bash", "shell"],
  [".ps1", "shell"],
  [".psm1", "shell"],
  [".yml", "yaml"],
  [".yaml", "yaml"],
  [".tf", "terraform"],
  [".json", "json"],
]);
// Content that no repository entrypoint executes as a client: prose, styles,
// media, fonts, locks, examples, SQL bodies and resolver manifests.
const DATA_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".css",
  ".html",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".csv",
  ".sql",
  ".lock",
  ".hcl",
  ".toml",
  ".manifest",
  ".example",
  ".gitignore",
  ".gitattributes",
  ".dockerignore",
  ".prettierignore",
  ".npmrc",
]);
const DRIVER_PACKAGES = new Set(["pg", "pg-pool", "pg-native", "postgres", "pg-promise", "knex", "slonik"]);
const PARSER_PACKAGES = new Set(["pg-connection-string"]);
const TEST_PACKAGES = new Set(["vitest", "@playwright/test", "node:test"]);
const CLI_NAMES = "psql|pg_dump|pg_restore|pg_dumpall";
const CLI_LITERAL = new RegExp(`^(?:exec\\s+)?(?:${CLI_NAMES})(?:\\s|$)`, "u");
const SHELL_CLI = new RegExp(`(?<![\\w./-])(?:${CLI_NAMES})(?![\\w./-])`, "gu");
const SHELL_CONTAINER_EXEC = /\b(?:docker|podman|kubectl|compose)\b[^\n;|&]*\bexec\b/u;
// An in-container CLI that names no connection target reaches only the
// container's own local socket. A URL, a URL-valued variable, a libpq host
// variable or a non-socket host, spaced or attached, names another database.
const CLI_CONNECTION_TARGET =
  /postgres(?:ql)?:\/\/|url|Url|URL|\bPG(?:HOST|HOSTADDR|SERVICE)\b|(?:^|[\s"',[(])(?:-h|--host(?![\w-]))(?![=\s"',]*\/)/u;
const WEAK_MODES = "require|prefer|allow|verify-ca|no-verify";
const DOWNGRADES = [
  /\brejectUnauthorized\s*(?<![=!])[:=](?!=)\s*false\b/u,
  /\bNODE_TLS_REJECT_UNAUTHORIZED\s*(?<![=!])[:=](?!=)\s*["']?0\b/u,
  new RegExp(`\\bsslmode\\s*=\\s*(?:${WEAK_MODES})\\b`, "iu"),
  new RegExp(`\\bsslmode["']?\\s*[:,]\\s*["'](?:${WEAK_MODES})["']`, "iu"),
  new RegExp(`\\bPGSSLMODE\\s*(?<![=!])[:=](?!=)\\s*["']?(?:${WEAK_MODES})\\b`, "u"),
];
const COPIED_PARSER = /\.get\(\s*["'](?:sslmode|sslrootcert)["']\s*\)/u;
const SEAM_CALL = /\b(?:createPgPool|createPgClient|admitPostgresClientConnection)\s*\(/u;
const TRUST_CALL = /\b(?:postgresClientConfig|resolvePostgresSsl)\s*\(/u;
const RAW_CONNECTION_KEY = /[{,]\s*connectionString\s*[:,}]/u;
const GENERIC_CLIENT_SHAPE = new RegExp(
  `(?<![\\w./-])(?:${CLI_NAMES}|tokio_postgres|psycopg2?|asyncpg|libpq)(?![\\w./-])|postgres(?:ql)?://|\\bsslmode\\b|\\brejectUnauthorized\\b`,
  "u",
);
// No general Rust program analysis is claimed here. Admit only the reviewed
// connector (including its TLS/config implementation), each reviewed reader's
// ManagedClient uses, and the HTTP adapter bound to its exact native readers.
// A new binding, program or client needs review.
// Pins cover complete sources, not tokens that could survive in dead code.
// Each reader pins the files that define the statements and parameters it
// sends, separately from the files that open and drive the connection.
const nativeProof = {
  ownerManifest: "000f38ba93fac24d6516de3fed8935618f136bb51910a245089d24fc315df824",
  owner: "6737151813df3420e724480b428314bf5a7955e63963ebf03fb3d8ce10cd13b3",
  readers: [
    {
      manifest: "98f1caba62aaaf7f4c1b6ae7f3039aafaf1e9828fea19c5dcb22939d2a4162ec",
      statements: {
        "src/lib.rs": "ee455ab09a932e1ab32e25051426bce7ef367fe48aed0f3bbbaed67aeb7910fe",
        "src/admission.rs": "c70420bdd8822349820b05fc7e1cd5487eb6b7f78e54d8666cb935f25ef443ef",
        "../search-paging/Cargo.toml": "1f3c6c851de4b2a458e5674ec009628616b80039875e710db073679dd93b7f10",
        "../search-paging/src/lib.rs": "4a22971aa2f60fe18b62cbea18ff43af9cd1e7cbc6e4e095f93871f5ac803286",
        "../search-paging/src/cursor.rs": "998c3375484757d088f7ddd357f75f88f373aa7aa022e5cff4ef45b6fe0b1610",
        "../search-paging/src/bulk_cart.rs": "a077393db2e420b952fc6176f471174fae50b711ca3eb8e6006911f427d04884",
        "../search-paging/src/lexical.rs": "ee6b687d70d0fda161a8e4286687969bee2363570bbcb7046736db813f1513ee",
        "../search-paging/src/lexical/correction.rs":
          "ebdd11abeb9defcea5bdb726ea7b4d5aad6d595e656c27527f45f9ccf1f0d42b",
        "../search-paging/src/lexical/execute.rs": "357ec4d76f95c064cfd4f61de867e325644e3dc931aea7803c3b56fafc1cacf4",
        "../search-paging/src/lexical/facet_groups.rs":
          "3113bb5283da5d375540837de657cd78a0f91c8f00f4c798db7475374c57a021",
        "../search-paging/src/lexical/facets.rs": "ef77b737debe15e310b35d391b66806189f38351d27b6fbede02ef56a1e19415",
        "../search-paging/src/lexical/filters.rs": "3fa807f201e451c3c6fff031f6b55af4031587bf8f469f946d64bc12259b2a6a",
        "../search-paging/src/lexical/interpretation.rs":
          "88326425481c0dceb38727e3fcba12448e584ab2a2faa3c06c74407cf7cbd8f7",
        "../search-paging/src/lexical/page.rs": "0bd294e5d9af0ae4db9454312f8101d3c85f3bddff005f577929bfa18f0c7a06",
        "../search-paging/src/lexical/recovery.rs": "7b5751036f67aff811f3c1d6580348274c02cb5c73c19a25f87e1c2d28c90482",
        "../search-paging/src/lexical/retrieve.rs": "655354063114680792b511298821083499ee8a4909902ff2ed41f998287413c5",
        "../search-paging/src/lexical/semantic.rs": "afd68b32245865f09e677e706826b8539e5a657bbf17a3e55a2443fa7a068a2e",
        "../search-paging/src/lexical/structured.rs":
          "bc3bf4772312f4d22116ce1a3124033fdbf44e8e9adcb77ba78702296d32e66f",
        "../search-paging/src/lexical/text.rs": "21ae712feab6bc1c026b32eeb1c6cfc6b316ec55115acfaba3e6a3f6a302b2ce",
        "../search-paging/src/lexical/text_unicode17.rs":
          "6649ccb2a6a1b05a2ffff5a51d46bf91ef9a9b4ac49936b96c440e993abbc4cb",
        "../search-postgres-parameters/Cargo.toml": "5f1c08ff2fcd9ab8de512d48781c9c890ff61b58a048e5e5e233d1a13a1a2467",
        "../search-postgres-parameters/src/lib.rs": "826a210c4d333c405eadb012471e4593fa95987cc221feb8eb5f11d78665a220",
        "../search-postgres-parameters/src/read_port.rs":
          "dc9e4380540fe3ab02c1e0b255ca26dacd1f76c1b27b8fade26817f940292149",
        "../search-postgres-parameters/src/hydration.rs":
          "b056234363396f638c5dae95a4ab051ccbd5004731217bc76e4f8d23017175b7",
        "../search-postgres-parameters/src/items.rs":
          "619ef2b98a28dce7e3f669704567efd6ff9a9e83a35fefc0789c2848617701fa",
        "../search-postgres-parameters/src/rows.rs": "d2ef2aeae02b940840d6e9557b284f631245c52072084ca0b0218808610d7781",
        "../../api/search-request/Cargo.toml": "5a1575ab66b326b642f06a2a7ee84ccd6812c6dd81d685bc1c6241ec26ceb1cd",
        "../../api/search-request/src/lib.rs": "b4f55f1a8df0b36d81db531a7ddadc169600adf27913b824977316a6fca3bed9",
        "../../api/search-request/src/http.rs": "b05fc876aef88d827214329bc7172a6605fc90c920e8f63d7108e7c02edf659a",
        "../../api/search-request/src/read.rs": "08675d4c409d976892663a862cfa0d235cba0787e92dd67d99f4b7f97fafc636",
      },
      consumers: {
        "src/postgres.rs": "bb493cd1b70021c1ee3c501dfeeb27e5eb936f41cf489c19ea5e4c7595070065",
        "examples/native_search_parity.rs": "e16a4db8a27de94fe23d3c44269090fd2bbe051c1bec814f5dd666d6f7fe52c6",
      },
    },
    {
      manifest: "cca6563f0a03e232d69b54d96089d9339f899847a4eee935298751d65174f108",
      statements: {
        "src/lib.rs": "dc51f7aa8593c56fb4363033f9f0370b0fb6abe972b0202c35f0b6fc62097bcf",
        "src/sql/source.sql": "3a493ae8b84e6c363c50f26854ab4f40ff8a2a86740dcc66b1e31168a60179eb",
        "src/sql/semantic.sql": "9fdc2a72f476fb431d38b66c09cb5329b03223bb4d17a00acc1b1e523b0bb2ca",
        "src/sql/category.sql": "69d1a50ec31da02331ff0b2303d1104e8d5f498a757fe563e24ade856176aabc",
      },
      consumers: {
        "src/postgres.rs": "6924b09eba0d7245b7de90b78ad1e9d89d5fd4d323105a3f9b6b36eb8cd448ef",
        "examples/native_similar_items_parity.rs": "f1c0dd9306ce6ed87cec1683cac9ddd44728d6b66471aef81c6e629869a5d622",
      },
      adapterDependency: "chase-sets-discovery-similar-items",
    },
    {
      manifest: "34fd7c33f1280de8e2c6f5507e36dc5a5039e64613a5b34be5d3c60e4610db84",
      statements: {
        "src/lib.rs": "87799167474b519cae9d825f5c8ab9793a8881b89625d0af9dd7122359c523a6",
      },
      consumers: {
        "src/postgres.rs": "a71659b0afd4821c2278ed2fb63344b8e1e3e84a69142a7808e0139960dc3b40",
        "examples/native_suggestion_parity.rs": "2362d4aa613cdb4b4c2836b4c9f8532c0a75c3812216c1afbc2f691a47e90542",
      },
      adapterDependency: "chase-sets-discovery-suggestions",
    },
    {
      manifest: "d05ff7002ccfdc816be280a005b6ff132223f6ef07aa3030c8c8ee83d162fb9b",
      statements: {
        "src/lib.rs": "673bb7f73f3cfaa86f5e86fad5d6f2dee07ec4ddc004253e94e83db8b3c4e588",
        "src/item_page.sql": "ad4152ecb1a01334e45be3651255a5a8dd51c47a689ae4bc7a2ba925db35ffc8",
        "src/sql/contents.sql": "0a6df27196eb59f6f4bbe3d02cf89976daed06332278f52f5aeba5f67d9a0fe7",
        "src/sql/included_in.sql": "2f38a34ad9109fb802e89e62cbae1e5ee00e3b165961e827fd274a96a1473f6a",
        "src/sql/listing_window.sql": "4c4a5039c0c90d5c45a579653dcbed3d8462222cebc3ce9e766e949039c6c9eb",
        "src/sql/market_summary.sql": "95fff72cb27869a908877d9f75c51f23ad231e05a806cebfb4d170be29afb059",
        "src/sql/offer_window.sql": "b6b678038dc3b87460706c986823aaba3495ebb59b489c9e73ee8527e7bfd006",
        "src/sql/product_listings.sql": "7be29f05410f979c1081e3ecd9352c8ba5f4c3c539403507330adb5a9c9a15c7",
        "src/sql/product_offers.sql": "aadab94a309bf462ac045a706ee63ebfcaefc66bb2d06d351995d1b5522548f7",
      },
      consumers: {
        "src/postgres.rs": "75cdb7f34beadeac5492bcc2bc5916b1c264daa4ab2055680f37e7e0f45b695f",
        "examples/native_item_page_parity.rs": "915e04ee203aed0cc6c85eae71d387ae33d2f40b8d843124eeffc6e443d75e51",
      },
      adapterDependency: "chase-sets-discovery-item-page",
    },
  ],
  adapterManifest: "dd1b49fbc044a98018b562e06c1383e7fd03ec631feba4e4265c56d4d8a671fa",
  adapters: {
    "src/lib.rs": "b70d7d76d35b72fc2b8282ba07b0ec5cf5dd2f960714af45345b66328d90871a",
    "src/main.rs": "c651ede47b2b9ba78ea16749b11870e9eb196911200e56e8507cdf5c27af9041",
    "examples/corten_suggestion_parity.rs": "299a7b076f82a0f84444c1e30e052c00339b7092c3b7020ba5d0ad4dbdb21825",
  },
};
// The connector and replay machinery are shared, not a grant to any
// projection. Each writer below must separately bind its handler and SQL.
const projectionRunner = {
  dir: "infrastructure/bounded-context-runtime/native-projection-runner",
  manifest: "2d6fe26210c32731faf9e21c71e41153eeb8ba097ee5675b7c1d4b80fd448f8b",
  statements: {
    "src/recovery.rs": "fb670ff5d30a85ec06214a5a127c42873c5969af40b2f21313e1a1048f8fd784",
    "src/lib.rs": "aa819bbb7e0385f873669d464ed84b1d19c74f9704b4b26682e1ea25e12a7846",
    // Product Measure Publication checks, assembly and digest.
    "src/measures.rs": "590593e69b16eb3efbbf0e78d0334cf12dfc7ecc17d2c5d34222a6c69f1e13c0",
    // Decides stored realtime payload text and topic normalization.
    "src/js.rs": "03e421a9d9a51e848af8d329aec57c824eab1fe12e2470c980087a1094126142",
    "../../event-core-postgres/native-read-model/Cargo.toml":
      "80cbb4f1dec404abddcc6a1ed1126f0b620b97ec42074f2330cd0662fe477b64",
    "../../event-core-postgres/native-read-model/src/lib.rs":
      "54e382fd6dee6cdcc37ecdcf623a2298da76bc3a1953315fb7b1fc6aded8f657",
    "../../event-core-postgres/native-read-model/src/event_page.rs":
      "669c0fd6f248474e6bf673ff9e96c068bb6edfe2492d3956c42c2924c0c7e49c",
    "../../bounded-context-runtime/native/Cargo.toml":
      "9033df2a4ee17b03796553186ef034da0c769576586cb51a82e6bd468bc9c28b",
    "../../bounded-context-runtime/native/src/lib.rs":
      "ec3f70db9f711f464998e4ef5d91ea326e64e8f58bd091f8a86b588e0cd84ccf",
    "../../bounded-context-runtime/native/src/subscription_application.rs":
      "71b4204e4d857d3c0ec6035d86dd93a5f8977aee02a070b383ffb87fd91b0c89",
    "../../bounded-context-runtime/native/src/subscription_application_transaction.rs":
      "0dc24ff6fea47d2da94e5990d48e4a5fdd2f783fefcc958e53e9517400bea372",
    "../../bounded-context-runtime/native/src/subscription_checkpoint.rs":
      "d01578d5b33f3b11e70933c6455a126ff7f6e8736b70e290dcf46c4da4142d06",
    "../../bounded-context-runtime/native/src/subscription_failure.rs":
      "dfb3ab33fd0a5d0cd9e736d07b37b0f36f57b1153db5e6e6e091345f8d27ea29",
    "../../bounded-context-runtime/native/src/subscription_page_transaction.rs":
      "e238f8be450c455ce9764511a3198bda679c71b0518c6d4114aae4ff4491436b",
    "../../bounded-context-runtime/native/src/subscription_poison.rs":
      "b5320682e83fe641c74be2ba1d048c540973e64c204370de28e1f8c9850aee4f",
    "../../bounded-context-runtime/native/src/subscription_replay.rs":
      "011f4829e8dcde59c49e5e12b1ad68b594495e84ece3b325e00eb2086ce9fad7",
    "../../bounded-context-runtime/native/src/subscription_stream.rs":
      "5bf113f567497a01f43ff271632225ba48e04490f104d6a9033785a307733cd0",
    "../../bounded-context-runtime/native/src/subscription_stream_retry.rs":
      "85f632124e37d7e418a7446fae3126138e44a17f9fe2541f2fca7b12eabcc592",
    "../../platform-runtime/native/Cargo.toml": "abb130f39232d449058e4764ccc22814eccd7490f9d38d657d7199a27ec36363",
    "../../platform-runtime/native/src/lib.rs": "1983aaac58a5a46ee0a821a65597c5d7c57d4a8e4859cd09361d73c80636fa27",
    "../../platform-runtime/native/src/worker_lease.rs":
      "bf361e2bb05b7a11585aafb397f0ee9fe2ab45a52448b7913197fcb04de0ab21",
    "../../platform-runtime/native/src/held_worker_lease.rs":
      "e7e6989a39c5ea8e78867d89bc1bc774ec6799a6fe7f60a7f8cf0a7564fed17b",
    "../../platform-runtime/native/src/worker_lease_session.rs":
      "59ad24e552945f692ba38aad575d8851043b94449e282a4c2e8e768d33e749f2",
  },
  consumers: {
    "src/postgres/recovery.rs": "865f560eb6f10032ea664e31f54028c90188c736170b28ac99dbfa7fbebaf6f8",
    "src/postgres/retry.rs": "a26d8980b5084de19233be2978dbf274c027be6e4a444f0c400a0e32e3771424",
    "src/pass.rs": "6447d309c740fa7b4c71fe02ca7b698b405611177fd630a7a9239a45f5fa4264",
    "src/postgres.rs": "24b2b5de920cdc0f9ec753ba4e66c8b3e01269b8f51f3706f202be6df6aded8d",
    "src/postgres/row.rs": "f69e4ffc24f9bd412e7b0ef05548bb7cf227fcfc4c393927f91dea8f6af00ea2",
    // Stages and assembles Product Measure Publications for a consumer.
    "src/postgres/measures.rs": "cfbb4870c477e639bc22452a2042080c614ff66208d30d24a5331c2eebe28d13",
    "src/postgres/realtime.rs": "e20f2fcd30aa43efcaa58638929930e81207b3f818ea3fb514c21a17625bd96e",
    "src/postgres/source.rs": "7f8cbf1cfa4fd69178b50a81c09fc1aa7102bcbd6b62456c768152d19ad7e104",
    "src/postgres/target.rs": "f0cb51cd9a90d2f93d2cd31635a6fe77f9a05a901b63bf2d342c5102972a3eea",
    "src/postgres/lease.rs": "ebfd52d90f2c2e5f13483f1354543d32e7cefa7cf8f1ef93439ff9c6757cdc34",
    // Runs a group's member subscriptions under its one lease.
    "src/postgres/group.rs": "f99c836f7efa5cf1f573cb76f6c4f036679ced04992b1a39850e77f52ff45f19",
    "src/postgres/handler.rs": "8723a6aa3e2c29a8c13ff3f0400688c59b2f238813dc9b36d638811012a87e23",
  },
};
const categoryWriter = {
  dir: "bounded-contexts/discovery/features/categories/read-model/category-projection-runner",
  manifest: "ebe22b76084c2fd95dff709e666602cf973b6dad2e930db18857260b2b8ad7df",
  statements: {
    "../category-projection-backend/Cargo.toml": "ca8b2300bb4774f9d38f41f5e776fe28464b61cc90d569d9f3f9cfc9b607ea1b",
    "../category-projection-backend/src/lib.rs": "2b3fafb4befde85a4ed1a8cb4c516a070ad0694de91c3de11ce6f04a827d16b7",
    "../category-projection-backend/src/envelope.rs":
      "0964f067174be64abf3de9bd587f7f2be7c0c08d609ca1d03dd68e65d33ab3af",
    "../category-projection-backend/src/localized.rs":
      "72d9a2d6e1b82cea8d24dd1f2b82e30ca7bf896d50f3419fc6110e6aeda66d2f",
    "../category-projection-backend/src/apply.rs": "a539c8ccab8d66c7ae540e20b20aa980e55192b9941768819bea17ac8c0c5650",
    "../category-projection-backend/src/items.rs": "dd06827524a602726b47b907623c1ac34eb271c4b504345f659504c695b10eb1",
    "../../../../support/runtime-support/slug-backend/Cargo.toml":
      "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../../../support/runtime-support/slug-backend/src/lib.rs":
      "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
  },
  consumers: {
    "src/lib.rs": "c14f6d2753c0199488ef78d661a5e9e4cf62521b62d8a5fd72bc8395e23eb91a",
    "src/envelope.rs": "788d52d9f10cd77562e4001a172e890372dc2c6ce16d733841311f4fc1454323",
    "src/postgres.rs": "0f02ee6657026b029af6e8168118499bdc368e3e5f25e37aac76edd1537d9a02",
    "examples/category_projection_runner_parity.rs": "d1c1abcb583bdfae057ba0e576c5b84fe2bb6c8564dc25476737487e74aba477",
  },
};
const categoryHost = {
  dir: "deployables/platform-worker/native",
  manifest: "64d6baf078456f66e724f9df354bd59dedbe134844714dfad7565a05378b04d6",
  consumers: {
    "src/bin/discovery-projections.rs": "180d00db448b09403d3f219ce837592727b73bd937b3ca938e1f95942285b70c",
    "src/projections/config.rs": "99fff0f069fce59cf80e5aa22c6124001d0dd861a5517056682615bc0de84520",
    "src/projections/tests.rs": "bc086c59380f49596c39c0df680bb32278fbed235bd771325773ef2aac616d48",
  },
};
const searchWriter = {
  dir: "bounded-contexts/discovery/features/search/read-model/search-projection-runner",
  manifest: "8d36ce1acaef3b9af8998fcc44352346966df27c613e32f5e09e07bfbfa5c436",
  statements: {
    "../search-projection-backend/Cargo.toml": "d42160738c6e7af46f1336dfe9bd18719c0dfd250b1e2ca177f5921c80649cc5",
    "../search-projection-backend/src/aliases.rs": "f657a29aaf698c662967cfbe3fe22b8e15eee7b5d93c95683612d7ea6eb79181",
    "../search-projection-backend/src/apply.rs": "3d905def3c624adb88956f10cda5910fda20ab5188df29f3bc4f5fd33eff62af",
    "../search-projection-backend/src/apply/cascade.rs":
      "002153084621b49d3e409f371ab66f4e4f410ad715a4c0901c87047db6e64e0d",
    "../search-projection-backend/src/apply/mirrors.rs":
      "60758fef3ff6d6204ed9915c78609277af51ff92cf556faca7461eaf5fcd79b8",
    "../search-projection-backend/src/apply/rebuild.rs":
      "e81d0bbeb9a1598bb87823fedf9a688a12afccba15782c072ffd74a54e717648",
    "../search-projection-backend/src/apply/refresh.rs":
      "ecbd6bb3fa5dce81060e421d48dcdb9a687ccb5549fc9ef77ca56f82d5852a52",
    "../search-projection-backend/src/apply/sql.rs": "e2ffe4615777fce99c7a03ba064bcaae81ad7c0a7915fae9e4b110f2513b7933",
    "../search-projection-backend/src/contents.rs": "2f1595e75d04409cbcce9131acf156e112e2ede3cde873936aae18c77b89de0f",
    "../search-projection-backend/src/document.rs": "1b64590151acf9d9c92d4678339ed280613878c94c36ec6139e23956a149dcad",
    "../search-projection-backend/src/embedding.rs": "56e4088bbf3e115ed59ce7550fc1ea2bece1e4b6b3dbf72691e55965e80aeadb",
    "../search-projection-backend/src/envelope.rs": "6772c012e5785cb66d430de485c1d0d3d465fe8aa5f577d1e976c7849d8491df",
    "../search-projection-backend/src/fields.rs": "b8e94eab588e2dee1047ab6137b93ac05f64d7fc3a70fa275aff188b2936d8f9",
    "../search-projection-backend/src/items.rs": "8770e1a159863979f988095f8851bd952f116095eaf5fdf27b7ba20c921c4e89",
    "../search-projection-backend/src/lib.rs": "ebbb4ce78e3990320e7736ec7378dd11e8fbb9b33ee6e15267c1007663cb34ea",
    "../search-projection-backend/src/localized.rs": "ead30b96aa46d6f6fd5838df525a579133a857ceec2ee06d1ef46f3950dfaf42",
    "../search-projection-backend/src/references.rs":
      "61cff80423f6e6096ce21e7e9c09d1f9d9f9be9dadcc30a79f2d23957793ee84",
    "../search-projection-backend/src/search_text.rs":
      "26acfa3e9ae1a6c858f6e6846aca60f527eb44f087def6213c7f6b2b90e6cb2b",
    "../search-projection-backend/src/structures.rs":
      "c1994a21f8818cbf434f91a5465ab5b55af5a8dff0851d6dc64e0cd4d035bf3d",
    "../../../../support/runtime-support/slug-backend/Cargo.toml":
      "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../../../support/runtime-support/slug-backend/src/lib.rs":
      "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
  },
  consumers: {
    "examples/search_projection_runner_parity.rs": "a155fb3add8c8fc21680d5c8da81000c9b8b7aa9c9b7af90bd023e7fab9c8345",
    "src/envelope.rs": "e1c576012217592f6b1d4b5b6fda0d3c20ac311e3a3a1df5b3b62ab4e9dd179e",
    "src/lib.rs": "85894b104d1bf4da5b4dcea35c935c8b884307360b969d80df5e733d96988be8",
    "src/postgres.rs": "3bdea092278596c2bfa86ebcadf51a4a368b3191aa3fa4795ac2afba4e29418f",
    "src/postgres/statements.rs": "bf4cf4d9d8f85d4a129203bdf6c22a230b44541dd19621473548dff351be0b19",
  },
};
const allocationWriter = {
  dir: "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner",
  manifest: "3bcd7536afdeaffd5a41d1fb485b78e1f527815a1015e622e25935b28579a94a",
  statements: {
    "../channel-allocation-projection/Cargo.toml": "130b7e26a9ac5032941f732c234f79667bad29f5d1340755ab20e3b08e170f2a",
    "../channel-allocation-projection/src/lib.rs": "c303310295b8ba15487a3f875c9cc9d01b931587b2db8fd038c2aab9faa7ae04",
  },
  consumers: {
    // The read-only decode census plans facts and opens no session.
    "examples/channel_allocation_decode_census.rs": "2ddc54847c6a701ed29c9252e16cc7303be49d6ebec54779e9d975f11e3e8603",
    "examples/channel_allocation_runner_parity.rs": "2f7d76f29551000c2db1bd324a2c7ddea5fc6b589b5626d13f8b4df61c7dcb1d",
    "src/lib.rs": "c6ff10b05779c33e558d06620f535f6afa342dff4399056c47c40533178705a1",
    "src/postgres.rs": "82f508ddd05ec9de98198e3a7623fc31ac2b7e3b15ab0c14e620dfbec89907e3",
  },
};
// The hold collision runner holds Inventory's upsert and truncating reset and reads the shared Fact.
const holdCollisionWriter = {
  dir: "bounded-contexts/inventory/features/hold-collisions/read-model/hold-collision-runner",
  manifest: "a9bd21fef9c043567865b975f88e4f4abe67ec05694ed15088a0a83f4450a7a7",
  statements: {},
  consumers: {
    "examples/hold_collision_runner_parity.rs": "ad1060c80c0196d9cc47bc90361ef161fbab6098e138f8da85e8041e2491f132",
    "src/lib.rs": "f47ce13b652c2877a35d1a0094fa79c7a9e9d5544c81648cf435a4f4cc456e91",
    "src/postgres.rs": "9e0797ed84e055d5117f4759b04ddb374607bcaf172710afcc2ddf0590544462",
    "src/tests.rs": "6eb5ffb8276bd75ba27ce5cf8bff8910eeb2d802acfdb1fff8881088c6039b6f",
  },
};
// The item ledger runner holds Inventory's ledger insert and truncating reset, reads the hold projection's
// rows for lifecycle facts, and reads the shared Fact and each fact's stored audit through the shared handler.
const itemLedgerWriter = {
  dir: "bounded-contexts/inventory/features/inventory-items/read-model/item-ledger-runner",
  manifest: "47e13245de28ebe892ba30e8feda8975d48b57bec198437ca1ca13fc6c95dbf0",
  statements: {},
  consumers: {
    "examples/item_ledger_runner_parity.rs": "fd090192972d16ba59c1006fd475f0160ce0c1119d1471783784a365f65b83b3",
    "src/lib.rs": "228af5847dca155613741f5f98f9582d28ee422e10f07d6c74c00c9dbb8fa162",
    "src/postgres.rs": "80f93f29cc02a28885c5526a003a2233b8e143f87c1b6476b2c2f5c285d845de",
    "src/tests.rs": "7c85c7bc04959b705b0f67a89f1c091d827edaf3a02473c258bbe55630a3cef2",
  },
};
// The Checkout inventory supply runner holds Checkout's supply upserts, the
// seller option counter recompute and the replay-only reset, and reads the shared Fact.
const checkoutSupplyWriter = {
  dir: "bounded-contexts/checkout/features/cart/integrations/inventory/inventory-supply-runner",
  manifest: "b91869407d3e352d94d445ea055b1aaa195dbd830c6bcde7066bc85b9268eaaf",
  statements: {},
  consumers: {
    "examples/inventory_supply_runner_parity.rs": "25ca17b40bd0af33ad2e4e0ee275d434ddb352361563eb1560147ad2e3fe4f8f",
    "src/lib.rs": "af51c0dbaa3c80ace21b5391c4ab7d663c691d56d4c00da877741ab5ad563206",
    "src/postgres.rs": "8f2b4bbee9eeff774afc5066b320fd6b69887a4b419f21966ac5063f023df7e1",
    "src/tests.rs": "4585a41158c9479df9d92e4226ab49729219f63594d72acd311469b601eb30be",
  },
};
// The Checkout seller accounts runner holds Checkout's seller account, ship-from
// address and seller review writes and the as-seller counter refresh, and reads the shared Fact.
const checkoutSellerAccountsWriter = {
  dir: "bounded-contexts/checkout/features/cart/integrations/identity/seller-accounts-runner",
  manifest: "d8e6a5198386b6817583599490a544d3225974236e15c6808de734622af33c47",
  statements: {},
  consumers: {
    "examples/seller_accounts_runner_parity.rs": "66960798928ff7ea7de272fe1c5322d3b2d81f064b95301ab3566170d08f22a5",
    "src/lib.rs": "18ba0a9c186c74972b9f0534c070a644c2771152102266ca25ceb06ab4d3b975",
    "src/postgres.rs": "42805965b7052583d03f433cfa8f8c7fac8c2542153a17207a1742688caca5ef",
    "src/scoring.rs": "73e784992628d3a3bd356282195472605f354363100a9d4578e4b940b8a644aa",
    "src/slug.rs": "b80c199529599fc03367fdd4f200ffaa89353ecc3d7caa05085154e2b2d91a22",
    "src/tests.rs": "902c97a92c80b6156f6a45ed1951cce489984c50ae03c5a0812ad1bc77b5a074",
  },
};
const pickerWriter = {
  dir: "bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-runner",
  manifest: "f044819cb07f1b937971e12936aa664b3277265ba72d2244a3453b97cbe346bd",
  statements: {
    "../saved-list-picker-projection/Cargo.toml": "86037d46365850326d8f2e451e93ac2ac1959cf5e4e53346d7cc77fba37dc7c5",
    "../saved-list-picker-projection/src/lib.rs": "9d543e6d62da084cb972ebfdf34eaa863db9144600c573d22d278e15e540262b",
  },
  consumers: {
    "examples/picker_projection_runner_parity.rs": "d7df4229b19c23e0098e220d054d0f7a40a9d65e6c0db0053c052956cd70229d",
    "src/envelope.rs": "08c93aa9edd7299d6f710dd2def1811aba470aaa53af04c241f98c9264cc6863",
    "src/lib.rs": "f7caced7dcf1a074cd04988c25dd141da1ac5ceeba4f309f58bef3680e092e0b",
    "src/postgres.rs": "4d02dd1e573735814489b4ec264062c919a15dcf5557c863d5ffc08015a2e113",
  },
};
const feedRowWriter = {
  dir: "bounded-contexts/discovery/features/google-shopping-operations/read-model/feed-row-projection-runner",
  manifest: "844687272e81e553561bd03e662228f8168ee2694bc8d5555c3717634e1cabd2",
  statements: {
    "../feed-row-projection-backend/Cargo.toml": "5e44b834c3eb9f1ccc08f2b532d5b027eeca8baffc132c207fa5af9b5ea153c4",
    "../feed-row-projection-backend/src/apply.rs": "098e6a0af7f6d5baf76ced89499aaa3d4244b910bcda24c0f2ef9f06fbeba8c4",
    "../feed-row-projection-backend/src/js.rs": "d1b4de8414435596852f47bc8be0e6f4cc7d1c14cc2e28703d04b31ae20d1e95",
    "../feed-row-projection-backend/src/lib.rs": "0d47234a908fbdefce3ed868c2fb212b54af9c7b18ddb1bc5cf5ce5bad45d132",
    "../feed-row-projection-backend/src/row.rs": "7d64d1408ac4510bfa08716aa777957c0a3c2b225317d4c42193ad65f962b667",
  },
  consumers: {
    "examples/feed_row_projection_runner_parity.rs": "22f0e0893737461d49596ed9464272d8bcf05a8a1191d539d656b9a92573fb0d",
    // The read-only decode census plans facts, builds rows and opens no session.
    "examples/feed_row_decode_census.rs": "bfb0d6f4bd87a1af2644abdf655ee62416e37b6097dd054172454e0f51194b8b",
    "src/envelope.rs": "4a71124ee82744dbb3f7727725d79dea7e304d8cee4cb5bab7bc4ec2da553dfd",
    "src/lib.rs": "41be2d484101d1e1ffc4834e9bb31a1db92afbed35643c79f2ace45c5a71da31",
    "src/postgres.rs": "a319443154bb3bfab8b2f8527d618ae0801e64a26f01af96927c1b185b46207d",
    "src/postgres/statements.rs": "67905bf95df65768f357269dbe45f0d35b43ec1a739bf3b7dbcd30e9f60b8d6c",
  },
};
// One shared handler set, registered as the same group by each adopting context.
const policyWriter = {
  dir: "infrastructure/platform-policy/native-projection-runner",
  manifest: "e1781f9f359d9c06eb355d8e841d308dc8ca6abb28cc06b06edc14b757108be4",
  // The plan holds the statements and reads the shared Fact, so it is a consumer too.
  statements: {},
  consumers: {
    "src/plan.rs": "4c14eebcdb70760eadbfe37d2774d8d035eee019fe65730abdfc609fdc0b0bff",
    "examples/policy_projection_runner_parity.rs": "3ef999e76b01b99c534997a8d2be6efcb65249ea091fdc915ab08bef7daf136e",
    // The read-only decode census plans facts and opens no session.
    "examples/policy_decode_census.rs": "a90c7dbf56a96eabde610e568deea63a6d188664b981cca39b37aae7bf7062f2",
    "src/lib.rs": "29d61fd36061546f2f7a2bca38558729e415a630d1b58f20207559fb19709ebd",
    "src/postgres.rs": "843e9860ca1dea2ee842522fdc6d85857652aedea983b8d69ebda8406bf823d8",
    "src/tests.rs": "871c179e93d4412ced87467ec048da5e41189053ec979a68c355e15845546f31",
  },
};
// The runner binds the incumbent's pure offer-standing statements to the shared handler.
const standingWriter = {
  dir: "bounded-contexts/discovery/support/market-support/offer-standing-runner",
  manifest: "bd9b48515a86b05118b9092927a53fbed0166a4fe0b3e5801cda0026b9671ce6",
  statements: {
    "../offer-standing-native/Cargo.toml": "978b34a5daa2e27d4442fd514fc21843ced753db6d04cba9c03bf8adb0883757",
    "../offer-standing-native/src/lib.rs": "c3e627086a1fd1f4592b069b7a64d37cbb01d9f9abf85ccd19016f5fab923b8b",
  },
  consumers: {
    "examples/offer_standing_runner_parity.rs": "b390f305b47bc514026f82fe87573b8dde39990ccbfcb9dc2cd68edf1d084b5a",
    // The read-only decode census runs the decoder against a stub and opens no session.
    "examples/offer_standing_decode_census.rs": "915eb77aa0ccf77e68070f2909b6ed353d8a913c85f27db1cfcad06aecec1594",
    "src/lib.rs": "dba85589465118842ed8081736aabbf7fe963410468d4ed001ffb27cb5eded0c",
    "src/postgres.rs": "e965932346dba64d293d6ca7484b62355f6325ca3db824af23219cb82609adab",
    "src/tests.rs": "a83eef5f375b1128169cc11963a73096b5b3fbe9e94f9e468283127cc8286323",
  },
};
// The plan holds the product-alert page statements and reads the shared Fact.
const alertPageWriter = {
  dir: "bounded-contexts/discovery/features/product-alerts/read-model/alert-page-runner",
  manifest: "4788e9dfab3f99410191deee1df3cc6d43a168dc4046b3c81338382392cd07c5",
  statements: {},
  consumers: {
    "examples/alert_page_runner_parity.rs": "511fdd2b843b5dee089962b4232d7877d4d1cfdc9bf24fc88f888965372c79c9",
    // The read-only decode census plans facts and opens no session.
    "examples/alert_page_decode_census.rs": "fc1efd182edfcdd0066b1be58d24892588db072d68e4f3f112a280609c7126c1",
    "src/lib.rs": "866ebec169280c4ff7bd0ba68bbc6922493028c8dfab814d564ba53495665a70",
    "src/plan.rs": "014645f057e667980e934f559b0faa0323f4487aeea1b45932f4dd122af747c0",
    "src/postgres.rs": "8cd21c8c2bc0f7d07e02f0e7cd812d4da3cce03fc99e73ff9715789498222511",
    "src/tests.rs": "89c2865f0b2b3ae36de73a9d90b753684cc486510e7c83bcef3e7f6006e901e7",
  },
};
// The plan holds the product-alert notification statements and reads the shared Fact.
const notifyWriter = {
  dir: "bounded-contexts/discovery/features/product-alerts/integrations/notifications/notification-runner",
  manifest: "ece3a12304a3278a7fcc790dbb2cdc4b291548925abaa746a568a7a6a288fd39",
  statements: {},
  consumers: {
    "examples/alert_notification_runner_parity.rs": "614222e4249a7264c1431f9431f2da2b955d5bee81cda51817f74deb8078f0f8",
    // The read-only decode census plans facts and opens no session.
    "examples/alert_notification_decode_census.rs": "d7306a3e54a30aff47f395e08921d9449c4cd8df92157a94d0f082c0d83f62f7",
    "src/lib.rs": "23843d23e8d029872b07556e80a2f95dd523d7f7e11ae85aec128320aeba02f9",
    "src/plan.rs": "9a58e666493284f67f1a0ec242ae324d523ecf1a8f6794812d326eca1667d08d",
    "src/postgres.rs": "94f6f1c34caebea847d26666f2ab5a572d84bf288b61e750b6f20751f9f89742",
    "src/tests.rs": "7f915ceb0b1412516100cda715ffa807cf4ac18a88ff392049cefc8aa3aff8b8",
  },
};
// The plan holds the listing photo statements and reads the shared Fact.
const photoWriter = {
  dir: "bounded-contexts/discovery/support/market-support/listing-photo-runner",
  manifest: "a1a81ca55d7a5f70365950615bbe00c3418ff291cab507774245f25b3fcadf00",
  statements: {},
  consumers: {
    "examples/listing_photo_runner_parity.rs": "b5a3c2c333ae125e8bacb51af963f009bb0884f7bcce321b56a07c81e9f35033",
    "src/lib.rs": "41a36474e2e679d64ceb9642abbba8568ea0462c27fdf885b621e83a382fdf2d",
    "src/postgres.rs": "38f7e4adb0c518f6432edf666c1a48c84ce979b6f171ad8c0a6cca06fbb1f615",
    "src/tests.rs": "e23b4ee87ab75f6930cf4afaa816757667e8a3bf41159595b3b54ba76ed39615",
  },
};
// The storage location runner holds Inventory's statements and linked reset and reads the shared Fact.
const storageLocationWriter = {
  dir: "bounded-contexts/inventory/features/storage-locations/read-model/storage-location-runner",
  manifest: "a3843a87e783ac2150495046efedd12b0b67507ca055f6491acc802a731b6c96",
  statements: {},
  consumers: {
    "examples/storage_location_runner_parity.rs": "25cb6a3d8c86eeb1d440deb11e20f7fb42ff960660af7425ca2f33862107edc4",
    "src/lib.rs": "87a02aa3079b7bfbd65d625caf4bf2ab1829fd26ef7fe5814f69eb408f11c0a8",
    "src/postgres.rs": "aa2ff3d87efdfc4735ccbb71237c97586792f42e8d82b1ba98c2bf637d15bc37",
    "src/tests.rs": "4d6089f63f3a1152382302b554779b7f6103d38b5952868e5fda7823fa875a62",
  },
};
// The turnaround publication runner holds Inventory's Marketplace listing inserts and truncating reset and reads the shared Fact.
const turnaroundPublicationWriter = {
  dir: "bounded-contexts/inventory/features/turnaround/read-model/turnaround-publication-runner",
  manifest: "deee7e3f27a7e787515f7102fd5f023a8d99141c8d97915a178725a6f02e83ef",
  statements: {},
  consumers: {
    "examples/turnaround_publication_runner_parity.rs":
      "40e5b148dd55df4d7d6031a4af4b164d2c9a7151753a76e74832411a90937c36",
    "src/lib.rs": "311a8a3be10410f85f91510c49545baafd58307a07fe9b44e3a1db6956190b3a",
    "src/postgres.rs": "dee6ba42bf9055bffb76c47f4ac58c15b1f13f7c3a90dfb854e0b73ae438bc45",
    "src/tests.rs": "973ac6d49b0a4cdcc445094eb0e1ff01dee148140ce71e70fa9e4e6fa3e2b3e6",
  },
};
// The reservation runner holds Inventory's statements and truncating reset and reads the shared Fact.
const reservationWriter = {
  dir: "bounded-contexts/inventory/features/reservations/read-model/reservation-runner",
  manifest: "8cd32e722e2ef59b7ea2b0e3543c0ff577ac0dc746417405385ac33f2097449a",
  statements: {},
  consumers: {
    "examples/reservation_runner_parity.rs": "1cfe7d6496a1695420715775dae745a0dec47fa25ab53ed45996aedc7411950c",
    "src/lib.rs": "f2ea8aaba118ca5faf8b3e3e7b5bcaa36530240c86bc620e40bd7b2f35d68f10",
    "src/postgres.rs": "cda84ff8966c3b74d189293bd3ff4477c547d0eb06ff2c1841781ca0295b34bf",
    "src/tests.rs": "574895823d9e50f6a6d5aef26f560990f65894ff29dcfd108929b26605177641",
  },
};
// The item-detail runner holds its statements and reads the shared Fact; it
// reuses the search backend's localized text and the shared slug derivation.
const itemDetailWriter = {
  dir: "bounded-contexts/discovery/features/item-detail/read-model/item-detail-runner",
  manifest: "c8af5f4b17ee01737ce58f7fc9eabf79c13bd50ad8023d3ae928d1e6d4f0c22d",
  statements: {
    "src/sql.rs": "5842583067dab4fe31a40ddbd79a6148862678bdf4e2378b26ea638f34827e18",
    "../../../search/read-model/search-projection-backend/Cargo.toml":
      "d42160738c6e7af46f1336dfe9bd18719c0dfd250b1e2ca177f5921c80649cc5",
    "../../../search/read-model/search-projection-backend/src/lib.rs":
      "ebbb4ce78e3990320e7736ec7378dd11e8fbb9b33ee6e15267c1007663cb34ea",
    "../../../search/read-model/search-projection-backend/src/localized.rs":
      "ead30b96aa46d6f6fd5838df525a579133a857ceec2ee06d1ef46f3950dfaf42",
    "../../../search/read-model/search-projection-backend/src/envelope.rs":
      "6772c012e5785cb66d430de485c1d0d3d465fe8aa5f577d1e976c7849d8491df",
    "../../../../support/runtime-support/slug-backend/Cargo.toml":
      "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../../../support/runtime-support/slug-backend/src/lib.rs":
      "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
  },
  consumers: {
    "examples/item_detail_runner_parity.rs": "829ef7a49874f6e6d342cb1e50c9dd46fb4ffb3151abbdd5f814263b525ba770",
    // The read-only decode census plans facts and opens no session.
    "examples/item_detail_decode_census.rs": "5ce403019d6d21dabd54b2d847fe1e827d7dafcc0d14515aed5fa660952dd543",
    "src/lib.rs": "695ca6dcc5cac8e5a3d144a2be4571288d4a078ff0fe1a75a0d7eeb4e024d5c5",
    "src/page.rs": "ebdc37b7709cf38ca0c48c4ddcf53c755634f8d229e4f43813ff0328da649dfe",
    "src/plan.rs": "8059ad6ae9881801fc0caabc89ac7b7549235de055ca34ec8e2e7db9ac663042",
    "src/postgres.rs": "b0c40a0ec3b6404bd392a0c0be6c0bb874b1205c2c7dd12e4e36f5dffcd25b8f",
    "src/tests.rs": "df9286859e2eb3488206a452e24d6356b6891349a35fb005b77b87558f9165e1",
  },
};
// Binds the support affected-line-amount group's two subscriptions to the shared group runner.
const affectedLineWriter = {
  dir: "bounded-contexts/platform-operations/features/support-requests/integrations/source/affected-line-amount-runner",
  manifest: "94b8bf9107591434868d41d33df516ada434c73ba56a15e6af532f9e2ff97abf",
  statements: {},
  consumers: {
    "examples/affected_line_amount_runner_parity.rs":
      "6aec2f94eee131d7f3d62b8a18cb5be607ae80e0a06091036e400493143dd3f2",
    // The read-only decode census plans facts and opens no session.
    "examples/affected_line_decode_census.rs": "655b73f80122b20558c0b1261b6d0e288708fe57ff4f5dc5ee7aea155ff56b85",
    "src/lib.rs": "4708cc1539f0f79b10b873456a60ac1d5c7b29352b3042971ff11cc555515b44",
    "src/plan.rs": "4cc02ec085a7e6796cafa820c9c8811c3e1d30fd04b9512367de1d143394c3f9",
    "src/postgres.rs": "d53cd0c42529a848851ee50ce1934d93243790f227243db9c03ceced78d1d5bb",
    "src/tests.rs": "465bba803580b4ad383a552f75dbc247ec9953232d3dd105b78f73ea9dc02a84",
  },
};
// The hold runner holds Inventory's hold upsert, transitions and linked reset and reads the shared Fact;
// its placement retries the item foreign key through the shared handler.
const holdWriter = {
  dir: "bounded-contexts/inventory/features/holds/read-model/hold-runner",
  manifest: "3fb79bdeb8a35326aadd0221fbf800f95b5c6e5927c3d3512db5c4afdfddd700",
  statements: {},
  consumers: {
    "examples/hold_runner_parity.rs": "b290939483cfb03d08ee15d8223390659d40f8edf6ba36950c4f2a7b3371f27b",
    "src/lib.rs": "6c82f56ed5c19f469416d88d0db60a21944abc688d5826ab7734956edef77005",
    "src/postgres.rs": "77d90ea11654be0e17171cf6507a3db4ca3cff93dda49f7c1cb3026c2dc4e62a",
    "src/tests.rs": "3d8e3956d6fd66f548635fc35f779549162fd19d1dbf7863c5e39e98e9beb620",
  },
};
// The restock decision runner holds Inventory's decision upsert, recording and linked reset and reads the
// shared Fact; its pending decision retries the item foreign key through the shared handler.
const restockDecisionWriter = {
  dir: "bounded-contexts/inventory/features/restock-decisions/read-model/restock-decision-runner",
  manifest: "e21f5871899408f63cf8a19f5a4e25892d7609e84b5f128e84c6e60d4f6b6242",
  statements: {},
  consumers: {
    "examples/restock_decision_runner_parity.rs": "3944656819f2f2cae39ba2da6e91e484c038f603e6558a5f07db6da74067d211",
    "src/lib.rs": "b70f6c00b95253040350d553f8ffb63c7dcb18660f5924d3624aca47771e47d1",
    "src/postgres.rs": "d264ebcdb0034aaf932b9ce666676dfdcc45f45f8a40d5cef2635a611a1514a7",
    "src/tests.rs": "ac3b67eae2f32644d305f42ce03664fa92405ee1e7f52fceb6b7d694416a56ca",
  },
};
// The item runner holds Inventory's item upsert, adjustments, claims and linked reset and reads the
// shared Fact; its creation retries the storage location foreign key through the shared handler.
const itemWriter = {
  dir: "bounded-contexts/inventory/features/inventory-items/read-model/item-runner",
  manifest: "3f941f7a785d1a3fbc7f43fcb692dad546ebf7ff3571a4d98e7beafddeaace1f",
  statements: {},
  consumers: {
    "examples/item_runner_parity.rs": "a7c1972af1c062eb273c49ddf8585f6c20ba51ad58f28dd6c3921f55f866f0d1",
    "src/lib.rs": "d4454db18be817d6b37175d711d3cdd8c89c9ad7e646a59799946516b25ac531",
    "src/postgres.rs": "0ff6d0dde546ceb1673b0b60a04f018b9b1d8cce9b7a8e1c0762efe61879faa0",
    "src/tests.rs": "1bda424630ee3cfe2416df522471861967c1eb68ab0e6067054ceac0d8cde6a2",
  },
};
// The recovered item runner holds Inventory's recovered item upsert and updates, audit and value inserts and truncating reset;
// it reads the shared Fact and each fact's stored actor through the shared handler's source session.
const recoveredItemWriter = {
  dir: "bounded-contexts/inventory/features/recovered-items/read-model/recovered-item-runner",
  manifest: "be8786db2b73b2dcbf631da90cad2c23368b350472f44188f0d1a32930b342a8",
  statements: {},
  consumers: {
    "examples/recovered_item_runner_parity.rs": "fb7a266f1b7b5fb1ed940438ba8e30d6429ec056fecf8099a8e3b664da85948d",
    "src/lib.rs": "19d9abff2c349e372fea2f6d16c00ae80ee919f9f3e0ca648df52fb8706b83f4",
    "src/postgres.rs": "3774f892af03d7b6e13dc61d73b56caaaadf4a2ae4108cf725eda1ed855ca1cc",
    "src/tests.rs": "93a68216a5b3b14315f9766d4c472eab56a11106f08b17fc61f382605f53619a",
  },
};
// The turnaround runner holds Inventory's sale, receipt and correction inserts and truncating reset and reads the shared Fact.
const turnaroundWriter = {
  dir: "bounded-contexts/inventory/features/turnaround/read-model/turnaround-runner",
  manifest: "423159c98ed1d7f6c2eca0efe7680a193de8a5f1013f8646e2dacfce9187f76d",
  statements: {},
  consumers: {
    "examples/turnaround_runner_parity.rs": "c37f5164652fbac6069275cb9bbd2cf91bff44dfcf83cab386343a818aad5359",
    "src/lib.rs": "94892db6e10fc07b0cce9670693faccc47bd523e32c5a727b2a603adbcb8ffcf",
    "src/postgres.rs": "526e5915cb037c5060ed165dbceb760b38ccf6aa2d95434c2b829f5fcdc4beb7",
    "src/tests.rs": "c8c0295fa95313a20739fcf72884f52ca944de91981daccdd78289899886b774",
  },
};
// The Checkout catalog mirror runner holds Checkout's Catalog mirror writes and reads the mirror back to rebuild
// product schemas. Its statements and plan come from the pure shared catalog mirror crate, pinned here.
const checkoutCatalogWriter = {
  dir: "bounded-contexts/checkout/features/cart/integrations/catalog/catalog-item-runner",
  manifest: "cc39dbcc4d7a5e8b50223e3b1edca6c63c8d16c8c588f0517de7b9090f9cd196",
  statements: {
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/Cargo.toml":
      "81ca15c30d210a7cdd0acc1b11d081696040b7bad1011f26d6988a3b9901818c",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/lib.rs":
      "d65c4359bce29c32ff0fecf47f282d98b0bd3fc72bd884e539c8cc47a06f90db",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/measures.rs":
      "cd75d943cd837d0884ddc6c74d97999349cc0420727076375ede2683cd35d49b",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/js.rs":
      "c2f327be3dbd54b46e22561d29311c2c498412da342a04f6534bd24d70f8b3ce",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/schema.rs":
      "c98c25f2910034357eb3965379f1025e685e4a9d0d3f3161fe79efdd6c0d7f5d",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/sql.rs":
      "b53dadf0810327b2bc8b80da7a5488dbb44096fea583491eee9df889f6eb5d41",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/text.rs":
      "48aa107a47fbaa8189915ecbfdc5d4b9123213303b905d9c43cc704c2d05c4a4",
  },
  consumers: {
    "examples/catalog_item_runner_parity.rs": "fe1cfc2a568b11442a57da8534dc3a17c76fe0dac12edd840cb840e1b196c5ce",
    "src/lib.rs": "ddcfb358c0a48e14b1a9db20be6e9eaaa6917ecfcfcb948368a19534001e45f8",
    "src/postgres.rs": "345b15cebefea2a70e1effb3b22c8d8da582244f49c0fd002eadf080f3115fae",
    "src/tests.rs": "85af1bc679593d074f975858bfc91a96a75d415826fbc1371d0ca9c602854700",
  },
};
// The catalog mirror runner holds Inventory's Catalog mirror writes, reads the mirror back to rebuild product
// schemas, locks channel SKU fences to reopen links on changed card evidence, and reads the shared Fact.
const catalogItemWriter = {
  dir: "bounded-contexts/inventory/features/inventory-items/integrations/catalog/catalog-item-runner",
  manifest: "76f9e39775704505899b8070a9a21a4507a762034c0d8eea385a57e7457671f9",
  statements: {},
  consumers: {
    "examples/catalog_item_runner_parity.rs": "03b40d57b8f16e6e2dfe62b4fe16e865ec45c465b8266ae490bb5401aa68e86c",
    "src/lib.rs": "9f8c197d81074cdb883361a766c6ffc60951804dcd616f63988e37b21234c5a7",
    "src/postgres.rs": "4f6093a3bc26eef959c083abb69ed12c57cc415c5a4abd7ebd7ea88e56b09e5b",
    "src/schema.rs": "c98c25f2910034357eb3965379f1025e685e4a9d0d3f3161fe79efdd6c0d7f5d",
    "src/sql.rs": "81d3d1fef89cdf9ecd18545e72d52191eabb96f3eebe75362b88274359d1ebad",
    "src/tests.rs": "5da08907ac5d9c1555fcac0d0c62c394a6375ca15b33a7b7fe26755bb047011e",
    "src/text.rs": "ccd43ab0d569264d7b992c7a4f00469f5188b26dac163da9596c85b278bd7b53",
  },
};
// Binds the Discovery market group's six subscriptions to the shared group
// runner; its listings refresh feed rows through the bound feed row writer.
const marketWriter = {
  dir: "bounded-contexts/discovery/support/market-support/market-projection-runner",
  manifest: "88d7b2d46f717427e86320fed0b6cc65d18f1c7947ec4ea74aba9265b17a0ce1",
  statements: {
    "src/postgres/marketplace/sql.rs": "6a2787616c9e45321c78422741397b214ca32882396e135014777964e54faa3b",
    "../../runtime-support/slug-backend/Cargo.toml": "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../runtime-support/slug-backend/src/lib.rs": "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
  },
  consumers: {
    "examples/market_projection_runner_parity.rs": "624812ab1fd0974cf71406ff129ae4dd5b5138c79337ce1e20c9ef13769f76fb",
    // The read-only decode census plans facts and opens no session.
    "examples/market_decode_census.rs": "421b275730a1bb4ab04ebc4ee1b9cb3cb0f19f6ceb451f48d577afdbf1ffd7f2",
    "src/lib.rs": "40a32139c54e5718dcf1c4b332b3625445bf5fb61871a098d3a1a4d800cc8287",
    "src/decode.rs": "9e738ef80ba7c73751e8e40c2f61be7d3ea50ce9c3941504b01467fb91186726",
    "src/listing_json.rs": "0c7ebcc8cdd585ed8593326e4267d27584b8fa6e2ed18400552070b26ddd1a1b",
    "src/scoring.rs": "c87ace787b262ca65d9a422f50aac2acc30589b1dba624c9be1df18b6f14b87c",
    "src/tests.rs": "2af438668194bdb133961e68d4ee797bf16a8537ee4f947a6ce54b50d7bbc538",
    "src/postgres.rs": "99d0a43b23a938cad371a556ac0c056ad37c60d1764553d03e9dfdad03bc7af6",
    "src/postgres/bind.rs": "9af356d306141f98bc903fd0e6bec7825d74901d3dc20380f9b632329cf52d0e",
    "src/postgres/catalog.rs": "674b9e039e69eab9ccfdee23b0c4fff4bb0b200904ea31cec4b1975838d5167c",
    "src/postgres/checkout.rs": "3ee903f080ac496f51d1d31558a3bc804bca60488f366630013db70e53e3b6f3",
    "src/postgres/identity.rs": "2bff34edca6d032b844e29c117c7ebec03d2370d49dbcad5a54a47cdc768f012",
    "src/postgres/inventory.rs": "911cd4ac2837b43356b8b6053dd03f8fc94f02a2961506a68fac648e35b92016",
    "src/postgres/market.rs": "02cb9bfc57fa599676ccbf89d0d38092194c66470c168a4d1e0806fa3844def0",
    "src/postgres/marketplace.rs": "983e26f68fa8daef81b7a3292466818fe8f579657134cdda943adc39941187e0",
    "src/postgres/ordering.rs": "459410717dcdf280e413328c03df568b3a0fd475d7757c3f5025a934fdede133",
  },
};

// The Marketplace catalog mirror runner holds Marketplace's Catalog mirror, category and measure writes, stages
// measure publication parts and reads the mirror back to rebuild product schemas. Its statements and plan come from the pure shared catalog
// mirror crate, pinned here.
const marketplaceCatalogWriter = {
  dir: "bounded-contexts/marketplace/features/listings/integrations/supply/catalog-item-runner",
  manifest: "4dc8695bbe457b2a573ad24b039033095bdc45172b70be008b2962cc9bcb7943",
  statements: {
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/Cargo.toml":
      "81ca15c30d210a7cdd0acc1b11d081696040b7bad1011f26d6988a3b9901818c",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/lib.rs":
      "d65c4359bce29c32ff0fecf47f282d98b0bd3fc72bd884e539c8cc47a06f90db",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/js.rs":
      "c2f327be3dbd54b46e22561d29311c2c498412da342a04f6534bd24d70f8b3ce",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/measures.rs":
      "cd75d943cd837d0884ddc6c74d97999349cc0420727076375ede2683cd35d49b",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/schema.rs":
      "c98c25f2910034357eb3965379f1025e685e4a9d0d3f3161fe79efdd6c0d7f5d",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/sql.rs":
      "b53dadf0810327b2bc8b80da7a5488dbb44096fea583491eee9df889f6eb5d41",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/text.rs":
      "48aa107a47fbaa8189915ecbfdc5d4b9123213303b905d9c43cc704c2d05c4a4",
  },
  consumers: {
    "examples/catalog_item_runner_parity.rs": "9535d7743b75d8f40604a2a5279818f199ed59a91adc74f2c148a288dd14f8e0",
    "src/lib.rs": "086a5c5854d7c1f4956e37e759a311490cffc838db01e6847db5e48d55360d98",
    "src/postgres.rs": "acae37612e9e5ff25502e803d99cf8de2acd823410599d114ae5c4e5b6078d28",
    "src/sql.rs": "9c9fe5e055608cc05785483f645f2eeabd2a47b28cf75dc0e16e63fd9172e26e",
    "src/tests.rs": "41978a31486a73294cfbf8a408798510592a6c09cfac946826fa1dad04f896cb",
  },
};
// Every native crate that opens or wraps a PostgreSQL session, by its Cargo
// name, one per line in lexical order so additions merge independently. Its
// Rust path is the same name with underscores.
const postgresCrates = [
  "chase-sets-checkout-catalog-item-runner",
  "chase-sets-checkout-inventory-supply-runner",
  "chase-sets-checkout-seller-accounts-runner",
  "chase-sets-discovery-category-runner",
  "chase-sets-discovery-feed-row-runner",
  "chase-sets-discovery-item-detail-runner",
  "chase-sets-discovery-listing-photo-runner",
  "chase-sets-discovery-market-projection-runner",
  "chase-sets-discovery-offer-standing-runner",
  "chase-sets-discovery-product-alert-notification-runner",
  "chase-sets-discovery-product-alert-page-runner",
  "chase-sets-discovery-saved-list-picker-runner",
  "chase-sets-discovery-search-runner",
  "chase-sets-inventory-catalog-item-runner",
  "chase-sets-inventory-channel-allocation-runner",
  "chase-sets-inventory-hold-collision-runner",
  "chase-sets-inventory-hold-runner",
  "chase-sets-inventory-item-ledger-runner",
  "chase-sets-inventory-item-runner",
  "chase-sets-inventory-recovered-item-runner",
  "chase-sets-inventory-reservation-runner",
  "chase-sets-inventory-restock-decision-runner",
  "chase-sets-inventory-storage-location-runner",
  "chase-sets-inventory-turnaround-publication-runner",
  "chase-sets-inventory-turnaround-runner",
  "chase-sets-marketplace-catalog-item-runner",
  "chase-sets-platform-policy-projection-runner",
  "chase-sets-support-affected-line-amount-runner",
];
for (const [i, name] of postgresCrates.entries())
  if (!/^chase-sets(?:-[a-z0-9]+)+$/u.test(name) || (i > 0 && postgresCrates[i - 1] >= name))
    throw new Error("postgresCrates must be unique crate names in lexical order: " + name);
const rustDriver = new RegExp(
  String.raw`\b(?:tokio_postgres(?:_rustls)?|chase_sets_managed_postgres|chase_sets_projection_runner|` +
    postgresCrates.map((name) => name.replaceAll("-", "_")).join("|") +
    String.raw`|sqlx|diesel|NoTls|postgres_(?:native_tls|openssl))\b|\bpostgres\s*::\s*(?:Client|Config|NoTls|connect)\b|\bNative(?:Suggestion|ItemPage|Similar)Reader\s*::\s*open\b`,
  "u",
);
const cargoDriver = new RegExp(
  String.raw`(?<![\w-])(?:tokio-postgres|chase-sets-managed-postgres|chase-sets-projection-runner|` +
    postgresCrates.join("|") +
    String.raw`|chase-sets-discovery-suggestions|postgres|sqlx|diesel)(?![\w-])`,
  "u",
);

function rustDigest(file) {
  return file?.readable && createHash("sha256").update(file.text.replaceAll("\r\n", "\n")).digest("hex");
}

function markRustBindings(files) {
  const owners = [];
  const consumers = [];
  const adapters = [];
  for (const file of files.values()) {
    if (file.grammar !== "rust-client-manifest") continue;
    const dir = path.posix.dirname(file.path);
    const digest = rustDigest(file);
    if (digest === nativeProof.ownerManifest) {
      const source = files.get(path.posix.join(dir, "src/lib.rs"));
      if (rustDigest(source) === nativeProof.owner) owners.push({ file, source, dir });
    } else if (nativeProof.readers.some((reader) => reader.manifest === digest)) {
      consumers.push({ file, dir, reader: nativeProof.readers.find((reader) => reader.manifest === digest) });
    } else if (digest === nativeProof.adapterManifest) {
      adapters.push({ file, dir });
    }
  }
  if (owners.length !== 1) return;
  const owner = owners[0];
  owner.source.rustClass = "rust-validated-seam-owner";
  owner.file.rustClass = "rust-bound-manifest";
  function boundWriter(binding, ...dependencies) {
    const manifest = files.get(binding.dir + "/Cargo.toml");
    if (rustDigest(manifest) !== binding.manifest) return false;
    return (
      dependencies.every(([dependencyPattern, dependencyDir]) => {
        const dependency = dependencyPattern.exec(manifest.text)?.[1];
        return dependency && path.posix.join(binding.dir, dependency) === dependencyDir;
      }) &&
      Object.entries({ ...binding.statements, ...binding.consumers }).every(
        ([target, digest]) => rustDigest(files.get(path.posix.join(binding.dir, target))) === digest,
      )
    );
  }
  if (
    boundWriter(projectionRunner, [/^chase-sets-managed-postgres = \{ path = "([^"]+)"/mu, owner.dir]) &&
    boundWriter(categoryWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir])
  ) {
    const writers = [projectionRunner, categoryWriter];
    const searchBound = boundWriter(searchWriter, [
      /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
      projectionRunner.dir,
    ]);
    if (searchBound) writers.push(searchWriter);
    if (boundWriter(allocationWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(allocationWriter);
    if (
      boundWriter(holdCollisionWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir])
    )
      writers.push(holdCollisionWriter);
    if (
      boundWriter(checkoutSupplyWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir])
    )
      writers.push(checkoutSupplyWriter);
    if (
      boundWriter(checkoutSellerAccountsWriter, [
        /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
        projectionRunner.dir,
      ])
    )
      writers.push(checkoutSellerAccountsWriter);
    if (
      boundWriter(
        checkoutCatalogWriter,
        [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir],
        [
          /^chase-sets-catalog-mirror = \{ path = "([^"]+)"/mu,
          "infrastructure/event-core-postgres/native-catalog-mirror",
        ],
      )
    )
      writers.push(checkoutCatalogWriter);
    if (
      boundWriter(recoveredItemWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir])
    )
      writers.push(recoveredItemWriter);
    if (boundWriter(catalogItemWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(catalogItemWriter);
    if (boundWriter(itemWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(itemWriter);
    if (boundWriter(itemLedgerWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(itemLedgerWriter);
    if (
      boundWriter(restockDecisionWriter, [
        /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
        projectionRunner.dir,
      ])
    )
      writers.push(restockDecisionWriter);
    if (boundWriter(holdWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(holdWriter);
    if (boundWriter(turnaroundWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(turnaroundWriter);
    const pickerBound = boundWriter(pickerWriter, [
      /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
      projectionRunner.dir,
    ]);
    if (pickerBound) writers.push(pickerWriter);
    if (boundWriter(feedRowWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(feedRowWriter);
    // The market writer calls the feed row writer, so it binds only when that one is bound.
    if (
      writers.includes(feedRowWriter) &&
      boundWriter(
        marketWriter,
        [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir],
        [/^chase-sets-discovery-feed-row-runner = \{ path = "([^"]+)"/mu, feedRowWriter.dir],
        [
          /^chase-sets-discovery-projection-slugs = \{ path = "([^"]+)"/mu,
          path.posix.join(marketWriter.dir, "../../runtime-support/slug-backend"),
        ],
      )
    )
      writers.push(marketWriter);
    if (boundWriter(policyWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(policyWriter);
    if (boundWriter(standingWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(standingWriter);
    if (boundWriter(alertPageWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(alertPageWriter);
    if (boundWriter(notifyWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(notifyWriter);
    if (boundWriter(photoWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(photoWriter);
    if (
      boundWriter(storageLocationWriter, [
        /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
        projectionRunner.dir,
      ])
    )
      writers.push(storageLocationWriter);
    if (
      boundWriter(turnaroundPublicationWriter, [
        /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
        projectionRunner.dir,
      ])
    )
      writers.push(turnaroundPublicationWriter);
    if (boundWriter(reservationWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(reservationWriter);
    if (boundWriter(itemDetailWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(itemDetailWriter);
    if (
      boundWriter(affectedLineWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir])
    )
      writers.push(affectedLineWriter);
    if (
      boundWriter(
        marketplaceCatalogWriter,
        [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir],
        [
          /^chase-sets-catalog-mirror = \{ path = "([^"]+)"/mu,
          "infrastructure/event-core-postgres/native-catalog-mirror",
        ],
      )
    )
      writers.push(marketplaceCatalogWriter);
    // The host runs every writer, so it binds only when each resolves exactly to its bound writer.
    if (
      searchBound &&
      pickerBound &&
      boundWriter(
        categoryHost,
        [/^chase-sets-discovery-category-runner = \{ path = "([^"]+)"/mu, categoryWriter.dir],
        [/^chase-sets-discovery-search-runner = \{ path = "([^"]+)"/mu, searchWriter.dir],
        [/^chase-sets-discovery-saved-list-picker-runner = \{ path = "([^"]+)"/mu, pickerWriter.dir],
        [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir],
      )
    )
      writers.push(categoryHost);
    for (const binding of writers) {
      files.get(binding.dir + "/Cargo.toml").rustClass = "rust-bound-writer-manifest";
      for (const target of Object.keys(binding.consumers))
        files.get(path.posix.join(binding.dir, target)).rustClass = "rust-validated-seam-writer";
    }
  }
  const boundReaders = new Map();
  for (const { file, dir, reader } of consumers) {
    // Only parse this declaration in an exact, recognized Cargo manifest.
    // A crate named like the trust owner is not proof of a binding to it.
    const dependency = /^chase-sets-managed-postgres = \{ path = "([^"]+)"/mu.exec(file.text)?.[1];
    if (!dependency || path.posix.normalize(path.posix.join(dir, dependency)) !== owner.dir) continue;
    // Both consumers execute statements defined in the library, not at their call sites.
    const statementsIntact = Object.entries(reader.statements).every(
      ([target, expected]) => rustDigest(files.get(path.posix.join(dir, target))) === expected,
    );
    if (!statementsIntact) continue;
    let complete = true;
    for (const [target, expected] of Object.entries(reader.consumers)) {
      const source = files.get(path.posix.join(dir, target));
      if (rustDigest(source) === expected) source.rustClass = "rust-validated-seam-consumer";
      else complete = false;
    }
    if (complete) {
      file.rustClass = "rust-bound-manifest";
      boundReaders.set(dir, reader);
    }
  }
  for (const { file, dir } of adapters) {
    // The exact adapter manifest opts in to native-postgres. Its path must
    // resolve to a complete reader proof, not just a crate with the same name.
    const paths = new Map(
      Array.from(file.text.matchAll(/^([\w-]+) = \{ path = "([^"]+)"/gmu), ([, name, target]) => [
        name,
        path.posix.normalize(path.posix.join(dir, target)),
      ]),
    );
    // Only readers the adapter composes declare an adapterDependency; each must resolve exactly.
    const composed = nativeProof.readers.filter((reader) => reader.adapterDependency);
    if (!composed.every((reader) => boundReaders.get(paths.get(reader.adapterDependency)) === reader)) continue;
    const targets = Object.entries(nativeProof.adapters).map(([target, expected]) => ({
      source: files.get(path.posix.join(dir, target)),
      expected,
    }));
    if (targets.some(({ source, expected }) => rustDigest(source) !== expected)) continue;
    file.rustClass = "rust-bound-manifest";
    for (const { source } of targets) source.rustClass = "rust-validated-seam-consumer";
  }
}
// A path string is followed only where it is executed or loaded: inside the
// arguments of a process, loader or URL call, or as a dispatch-table value in a
// module that starts Node child processes.
const EXECUTING_CALLEE = /^(?:spawn\w*|exec\w*|fork|run\w*|tsImport|import|require|register|Worker|URL)$/u;
const ANY = "*";
const COMMAND_BREAK = "\u0001";
// A string that carries its own module imports is a program run elsewhere
// (kubectl exec, heredoc); it is read with the same JavaScript rules.
const EMBEDDED_PROGRAM =
  /^(?=[\s\S]{80})[\s\S]*(?:\bimport\b[^;\n]*\bfrom\s*["'][^"']+["']|\bimport\s*\(\s*["'][^"']+["']|\brequire\s*\(\s*["'][^"']+["'])/u;

export function scanManagedPostgresClientPolicy({ repoRoot = process.cwd(), head } = {}) {
  const entries = listTrackedEntries(repoRoot);
  const tracked = new Set(entries.map((entry) => entry.path));
  const files = new Map();
  for (const entry of entries) files.set(entry.path, readEntry(repoRoot, entry));
  const context = { ...buildResolutionContext(files, tracked), repoRoot, ignored: new Map() };
  for (const file of files.values()) analyze(file, context);
  markRustBindings(files);
  markOwners(files);
  markAuthority(files);
  const reach = {
    operational: traverse(files, (node) => node.roots.length > 0, false),
    authority: traverse(files, (node) => node.roots.some(holdsManagedAuthority), false),
    tests: traverse(files, (node) => node.testTool, true),
  };
  const members = [];
  const counts = {};
  for (const file of files.values()) {
    const member = classify(file, reach);
    counts[member.class] = (counts[member.class] ?? 0) + 1;
    if (member.class !== "no-client" && member.class !== "data-only") members.push(member);
  }
  const indeterminate = members.filter((member) => member.class === "INDETERMINATE").length;
  // Without exactly one seam owner and one runner URL producer, consumers and
  // managed runner jobs cannot be recognized, so the inventory would pass
  // vacuously; the anchors are reported and checked.
  const anchors = (flag) => [...files.values()].filter((file) => file.facts[flag]).map((file) => file.path);
  return {
    trustAnchors: {
      validatedSeam: anchors("definesSeam"),
      scheduledTrustConfig: anchors("definesTrustConfig"),
      runnerUrlProducer: anchors("definesRunnerProducer"),
    },
    schema: managedPostgresClientPolicyVersion,
    derivation: {
      command: "pnpm run check:managed-postgres-client-policy",
      source: managedPostgresClientPolicySource,
      head: head ?? readHead(repoRoot),
      version: managedPostgresClientPolicyVersion,
    },
    total: entries.length,
    scanned: [...files.values()].filter((file) => file.readable).length,
    handled: entries.length - indeterminate,
    indeterminate,
    unsafe: members.filter((member) => member.class === "unsafe").length,
    classes: Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right))),
    members: members.sort((left, right) => left.path.localeCompare(right.path)),
  };
}

function listTrackedEntries(repoRoot) {
  const output = execFileSync("git", ["ls-files", "-z", "--cached", "--stage"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
    windowsHide: true,
  });
  return output
    .split("\0")
    .filter(Boolean)
    .map((record) => ({ mode: record.slice(0, record.indexOf(" ")), path: record.slice(record.indexOf("\t") + 1) }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function readHead(repoRoot) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", windowsHide: true }).trim();
}

function newNode(id) {
  return {
    path: id,
    roots: [],
    edges: [],
    testTool: false,
    facts: {
      driverImports: [],
      valueImports: [],
      reExports: [],
      cliSites: [],
      downgrades: [],
      copiedParser: false,
      seamCalls: false,
      trustCalls: false,
      rawConnectionKey: false,
    },
  };
}

function readEntry(repoRoot, entry) {
  const file = { ...newNode(entry.path), readable: false, text: "", grammar: "unreadable", subNodes: new Map() };
  if (entry.mode === "160000" || entry.mode === "120000") return { ...file, readable: true, grammar: "data" };
  let bytes;
  try {
    bytes = readFileSync(path.join(repoRoot, entry.path));
  } catch {
    return file;
  }
  file.readable = true;
  if (bytes.subarray(0, 8000).includes(0)) return { ...file, grammar: "data" };
  file.text = bytes.toString("utf8");
  file.grammar = grammarOf(entry.path, file.text);
  return file;
}

function grammarOf(filePath, text) {
  const base = path.posix.basename(filePath);
  if (base === "Cargo.toml" && cargoDriver.test(text)) return "rust-client-manifest";
  if (/\.d\.[cm]?ts$/u.test(base)) return "declaration";
  const extension = path.posix.extname(base).toLowerCase() || (base.startsWith(".") ? base : "");
  if (GRAMMAR_BY_EXTENSION.has(extension)) return GRAMMAR_BY_EXTENSION.get(extension);
  if (DATA_EXTENSIONS.has(extension)) return "data";
  const shebang = /^#!.*\b(node|tsx|bash|sh|pwsh)\b/u.exec(text);
  if (shebang) return shebang[1] === "node" || shebang[1] === "tsx" ? "javascript" : "shell";
  const firstInstruction = text.split(/\r?\n/u).find((line) => line.trim() && !line.trim().startsWith("#"));
  if (firstInstruction && /^\s*(?:FROM|ARG)\s+\S/u.test(firstInstruction) && /^\s*FROM\s+\S/mu.test(text)) {
    return "dockerfile";
  }
  return "unsupported";
}

// ---------------------------------------------------------------------------
// Module resolution derived from tracked package manifests and tsconfig paths.

function buildResolutionContext(files, tracked) {
  const packages = new Map();
  const manifests = new Map();
  const aliases = new Map();
  for (const file of files.values()) {
    if (file.grammar !== "json") continue;
    const manifest = parseJson(file.text) ?? parseJson(stripJsonComments(file.text));
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) continue;
    const directory = path.posix.dirname(file.path);
    if (manifest.scripts && typeof manifest.scripts === "object") {
      file.packageScripts = Object.fromEntries(
        Object.entries(manifest.scripts).filter(([, value]) => typeof value === "string"),
      );
      manifests.set(directory, file.path);
    }
    if (typeof manifest.name === "string" && (manifest.scripts || manifest.exports || manifest.main)) {
      packages.set(manifest.name, { directory, manifest });
    }
    const paths = manifest.compilerOptions?.paths;
    if (paths && typeof paths === "object") {
      const base = joinPath(directory, manifest.compilerOptions.baseUrl ?? ".");
      for (const [key, targets] of Object.entries(paths)) {
        if (!aliases.has(key) && Array.isArray(targets)) {
          aliases.set(
            key,
            targets.map((target) => joinPath(base, target)),
          );
        }
      }
    }
  }
  return { files, tracked, packages, manifests, aliases };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stripJsonComments(text) {
  return text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (match, string) => string ?? "")
    .replace(/,(\s*[}\]])/gu, "$1");
}

function joinPath(...parts) {
  const joined = path.posix.normalize(path.posix.join(...parts));
  return joined.startsWith("./") ? joined.slice(2) : joined;
}

function resolveFile(candidate, tracked) {
  if (!candidate || candidate.startsWith("..")) return undefined;
  const base = candidate.replace(/\/$/u, "");
  const withoutJs = base.replace(/\.(?:m|c)?js$/u, "");
  const options = [
    base,
    ...JS_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...JS_EXTENSIONS.map((extension) => `${withoutJs}${extension}`),
    ...JS_EXTENSIONS.map((extension) => `${base}/index${extension}`),
  ];
  return options.find((option) => tracked.has(option));
}

function resolveExact(candidate, tracked) {
  return candidate && !candidate.startsWith("..") && tracked.has(candidate) ? candidate : undefined;
}

function resolveSpecifier(specifier, fromDirectory, context) {
  if (specifier.startsWith(".")) return resolveFile(joinPath(fromDirectory, specifier), context.tracked);
  if (specifier.startsWith("node:")) return undefined;
  for (const [key, targets] of context.aliases) {
    const star = key.indexOf("*");
    if (star < 0 ? key !== specifier : !specifier.startsWith(key.slice(0, star))) continue;
    const rest = star < 0 ? "" : specifier.slice(star, specifier.length - (key.length - star - 1));
    for (const target of targets) {
      // split/join substitutes every wildcard and never expands `$` patterns from the specifier.
      const resolved = resolveFile(target.split("*").join(rest), context.tracked);
      if (resolved) return resolved;
    }
  }
  const segments = specifier.split("/");
  const name = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
  const record = context.packages.get(name);
  if (!record) return undefined;
  const subpath = specifier.slice(name.length);
  const target = exportTarget(record.manifest.exports, subpath ? `.${subpath}` : ".");
  return resolveFile(
    joinPath(record.directory, target ?? (subpath ? `.${subpath}` : (record.manifest.main ?? "index"))),
    context.tracked,
  );
}

function exportTarget(exportsField, key) {
  if (typeof exportsField === "string") return key === "." ? exportsField : undefined;
  if (!exportsField || typeof exportsField !== "object") return undefined;
  const value = Object.hasOwn(exportsField, key) ? exportsField[key] : key === "." ? exportsField : undefined;
  return conditionTarget(value);
}

function conditionTarget(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return undefined;
  for (const condition of ["import", "node", "default", "types"]) {
    const target = conditionTarget(value[condition]);
    if (target) return target;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// JavaScript/TypeScript lexing. `code` drops comments; `masked` also blanks
// string contents so brackets and keywords are read only from code.

export function lexJavaScript(source) {
  const literals = [];
  let masked = "";
  let code = "";
  let index = 0;
  let lastSignificant = "";
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end < 0 ? source.length : end + 2;
      const blank = source.slice(index, stop).replace(/[^\n]/gu, " ");
      masked += blank;
      code += blank;
      index = stop;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      let value = "";
      let dynamic = false;
      while (end < source.length && source[end] !== char) {
        if (source[end] === "\\") {
          value += source[end + 1] ?? "";
          end += 2;
          continue;
        }
        if (char === "`" && source[end] === "$" && source[end + 1] === "{") {
          dynamic = true;
          let depth = 1;
          end += 2;
          while (end < source.length && depth > 0) {
            if (source[end] === "{") depth += 1;
            else if (source[end] === "}") depth -= 1;
            end += 1;
          }
          value += "\u0000";
          continue;
        }
        if (char !== "`" && source[end] === "\n") break;
        value += source[end];
        end += 1;
      }
      literals.push({ start: masked.length, length: end - index + 1, value, dynamic });
      masked += char + source.slice(index + 1, end).replace(/[^\n]/gu, " ") + (source[end] ?? "");
      code += source.slice(index, end + 1);
      index = end + 1;
      lastSignificant = char;
      continue;
    }
    if (char === "/" && (lastSignificant === "" || /[(,=:[!&|?{};+\-*%<>~^]/u.test(lastSignificant))) {
      let end = index + 1;
      let inClass = false;
      while (end < source.length && source[end] !== "\n") {
        if (source[end] === "\\") {
          end += 2;
          continue;
        }
        if (source[end] === "[") inClass = true;
        else if (source[end] === "]") inClass = false;
        else if (source[end] === "/" && !inClass) break;
        end += 1;
      }
      if (source[end] === "/") {
        masked += `/${" ".repeat(end - index - 1)}/`;
        code += source.slice(index, end + 1);
        index = end + 1;
        lastSignificant = "/";
        continue;
      }
    }
    masked += char;
    code += char;
    if (!/\s/u.test(char)) lastSignificant = /[\w$]/u.test(char) ? "a" : char;
    index += 1;
  }
  return { masked, code, literals };
}

function importContext(masked, literal) {
  const before = masked.slice(Math.max(0, literal.start - 200), literal.start);
  if (/\bfrom\s*$/u.test(before) || /\bimport\s*$/u.test(before)) return "static";
  if (/\bimport\s*\(\s*$/u.test(before) || /\btsImport\s*\(\s*$/u.test(before)) return "dynamic";
  if (/\b[A-Za-z_$][\w$]*[Rr]equire[\w$]*\s*\(\s*$|\brequire\s*\(\s*$/u.test(before)) return "require";
  return undefined;
}

function typeOnlyImport(masked, literal, kind) {
  if (kind === "dynamic") {
    const before = masked.slice(Math.max(0, literal.start - 40), literal.start);
    const after = masked.slice(literal.start + literal.length, literal.start + literal.length + 40);
    return /\btypeof\s+import\s*\(\s*$/u.test(before) || /^\s*\)\s*\.\s*[A-Z]/u.test(after);
  }
  if (kind !== "static") return false;
  const statementStart = Math.max(masked.lastIndexOf(";", literal.start), masked.lastIndexOf("}\n", literal.start));
  const head = /\b(?:import|export)\b([\s\S]*)$/u.exec(masked.slice(statementStart + 1, literal.start));
  if (!head) return false;
  const clause = head[1].replace(/\bfrom\s*$/u, "").trim();
  if (/^type\b/u.test(clause)) return true;
  const braces = /^\{([\s\S]*)\}$/u.exec(clause);
  return Boolean(braces) && braces[1].split(",").every((entry) => !entry.trim() || /^type\b/u.test(entry.trim()));
}

// One linear pass per masked source records the innermost open bracket before
// every position and each bracket's matching close.
const bracketIndexes = new Map();

function bracketIndex(masked) {
  let index = bracketIndexes.get(masked);
  if (index) return index;
  const inner = new Int32Array(masked.length + 1).fill(-1);
  const close = new Map();
  const stack = [];
  for (let position = 0; position < masked.length; position += 1) {
    inner[position] = stack.length > 0 ? stack[stack.length - 1] : -1;
    const char = masked[position];
    if (char === "(" || char === "[" || char === "{") stack.push(position);
    else if ((char === ")" || char === "]" || char === "}") && stack.length > 0) close.set(stack.pop(), position);
  }
  inner[masked.length] = stack.length > 0 ? stack[stack.length - 1] : -1;
  if (bracketIndexes.size > 4) bracketIndexes.clear();
  index = { inner, close };
  bracketIndexes.set(masked, index);
  return index;
}

function enclosingBracket(masked, position) {
  const { inner, close } = bracketIndex(masked);
  const start = inner[position];
  if (start === undefined || start < 0) return undefined;
  return { open: masked[start], start, end: close.get(start) ?? masked.length };
}

function matchingClose(text, start) {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return text.length;
}

function calleeBefore(masked, position) {
  return /([A-Za-z_$][\w$]*)\s*$/u.exec(masked.slice(Math.max(0, position - 80), position))?.[1];
}

// A CLI literal is a client invocation when it is an argv element or the
// program argument of a process call; it runs in a container when that argv
// carries an `exec` element before it, and is admitted when the argv passes the
// connection target through the validated seam.
function cliSiteFor(masked, code, literals, position) {
  const bracket = enclosingBracket(masked, position);
  if (!bracket) return undefined;
  const argvText = masked.slice(bracket.start, bracket.end + 1);
  const connectionTarget = CLI_CONNECTION_TARGET.test(code.slice(bracket.start, bracket.end + 1));
  if (bracket.open === "[") {
    const before = literals.filter((entry) => entry.start > bracket.start && entry.start < position);
    return {
      inContainer: before.some((entry) => entry.value === "exec"),
      connectionTarget,
      admitted: SEAM_CALL.test(argvText),
    };
  }
  if (bracket.open === "(" && /spawn|exec|run|process/iu.test(calleeBefore(masked, bracket.start) ?? "")) {
    return { inContainer: false, connectionTarget, admitted: SEAM_CALL.test(argvText) };
  }
  return undefined;
}

// Returns undefined when the path string is not executed, ANY for an executed
// path, or the selecting command name for a dispatch-table entry.
function executedPath(masked, literals, position, spawnsNode) {
  let cursor = position;
  for (let depth = 0; depth < 4; depth += 1) {
    const bracket = enclosingBracket(masked, cursor);
    if (!bracket) return undefined;
    if (bracket.open === "(" && EXECUTING_CALLEE.test(calleeBefore(masked, bracket.start) ?? "")) return ANY;
    const propertyValue = /[\w$"']\s*:\s*$/u.test(masked.slice(Math.max(0, position - 200), position));
    if (bracket.open === "{" && depth === 0 && spawnsNode && propertyValue) {
      const windowStart = Math.max(0, bracket.start - 200);
      const before = masked.slice(windowStart, bracket.start);
      const separator = /\s*:\s*$/u.exec(before);
      if (!separator) return ANY;
      const keyEnd = windowStart + separator.index;
      const key = literals.find((entry) => entry.start + entry.length === keyEnd);
      const bare = /([\w$-]+)$/u.exec(before.slice(0, separator.index))?.[1];
      return key?.value ?? bare ?? ANY;
    }
    cursor = bracket.start;
  }
  return undefined;
}

function analyzeJavaScript(node, source, context, directory, embedded = false) {
  const { masked, code, literals } = lexJavaScript(source);
  const spawnsNode = /\b(?:spawn|spawnSync|fork|execFile|execFileSync)\s*\(\s*process\.execPath\b/u.test(masked);
  const facts = node.facts;
  if (
    /\bexport\s+function\s+admitPostgresClientConnection\b/u.test(masked) &&
    /\bexport\s+function\s+createPgPool\b/u.test(masked) &&
    /\bexport\s+function\s+createPgClient\b/u.test(masked)
  ) {
    facts.definesSeam = true;
  }
  if (
    /\bexport\s+function\s+postgresClientConfig\b/u.test(masked) &&
    /\bexport\s+function\s+resolvePostgresSsl\b/u.test(masked)
  ) {
    facts.definesTrustConfig = true;
  }
  if (
    /\bexport\s+function\s+managedPostgresRunnerCaPath\b/u.test(masked) &&
    /\bexport\s+function\s+managedPostgresConnectionUrl\b/u.test(masked)
  ) {
    facts.definesRunnerProducer = true;
  }
  for (const literal of literals) {
    const kind = importContext(masked, literal);
    if (kind) {
      const specifier = literal.value;
      if (TEST_PACKAGES.has(specifier)) node.testTool = true;
      const typeOnly = typeOnlyImport(masked, literal, kind) || node.grammar === "declaration";
      const segments = specifier.split("/");
      const packageName = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
      if (DRIVER_PACKAGES.has(packageName) && !typeOnly) facts.driverImports.push({ specifier, kind });
      if (PARSER_PACKAGES.has(packageName) && !typeOnly) facts.copiedParser = true;
      if (literal.dynamic || typeOnly) continue;
      // An embedded program runs from an image that mirrors the repository
      // layout, so its relative imports are also read from the repository root.
      const target =
        resolveSpecifier(specifier, directory, context) ??
        (embedded && specifier.startsWith(".")
          ? resolveFile(joinPath(specifier.replace(/^(?:\.\.?\/)+/u, "")), context.tracked)
          : undefined);
      if (!target) continue;
      node.edges.push({ to: target, via: `import ${specifier}` });
      facts.valueImports.push(target);
      if (/^\s*export\b/u.test(masked.slice(masked.lastIndexOf("\n", literal.start) + 1, literal.start))) {
        facts.reExports.push(target);
      }
      continue;
    }
    if (CLI_LITERAL.test(literal.value)) {
      const windowStart = Math.max(0, literal.start - 120);
      const declaration = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/u.exec(
        masked.slice(windowStart, literal.start),
      );
      const positions = declaration
        ? [...masked.matchAll(new RegExp(`(?<![\\w$.])${declaration[1]}(?![\\w$])`, "gu"))]
            .map((match) => match.index)
            .filter((index) => index < windowStart + declaration.index || index > literal.start)
        : [literal.start];
      for (const position of positions) {
        const site = cliSiteFor(masked, code, literals, position);
        if (site) facts.cliSites.push({ ...site, origin: node.path, command: literal.value.split(/\s+/u).at(-1) });
      }
      continue;
    }
    if (!embedded && EMBEDDED_PROGRAM.test(literal.value)) {
      analyzeJavaScript(node, literal.value.replaceAll("\u0000", " "), context, directory, true);
      continue;
    }
    if (literal.dynamic || !/^[\w@.][\w@./-]*\.[A-Za-z]{1,5}$|^\.{1,2}\//u.test(literal.value)) continue;
    const selector = executedPath(masked, literals, literal.start, spawnsNode);
    if (selector === undefined) continue;
    const target =
      resolveFile(joinPath(directory, literal.value), context.tracked) ??
      resolveFile(joinPath(literal.value), context.tracked);
    if (target && target !== node.path) {
      node.edges.push({
        to: target,
        via: `path ${literal.value}`,
        dispatchKey: selector === ANY ? undefined : selector,
      });
    }
  }
  if (SEAM_CALL.test(masked)) facts.seamCalls = true;
  if (TRUST_CALL.test(masked)) facts.trustCalls = true;
  if (RAW_CONNECTION_KEY.test(masked)) facts.rawConnectionKey = true;
  if (COPIED_PARSER.test(code)) facts.copiedParser = true;
  scanDowngrades(code, facts, node.path);
}

function scanDowngrades(text, facts, origin) {
  for (const pattern of DOWNGRADES) {
    const match = pattern.exec(text);
    if (match) facts.downgrades.push({ origin, shape: match[0].slice(0, 80) });
  }
}

// ---------------------------------------------------------------------------
// Shell text: CLI invocations, package scripts and file references.

function analyzeShell(node, text, context, cwd) {
  const facts = node.facts;
  const logical = text.replace(/\\\r?\n/gu, " ");
  const commands = logical
    .split(/\r?\n/u)
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  for (const line of commands.split("\n")) {
    for (const match of line.matchAll(SHELL_CLI)) {
      facts.cliSites.push({
        inContainer: SHELL_CONTAINER_EXEC.test(line.slice(0, match.index)),
        connectionTarget: CLI_CONNECTION_TARGET.test(line),
        admitted: false,
        origin: node.path,
        command: match[0],
      });
    }
  }
  scanDowngrades(commands, facts, node.path);
  // Inline programs (heredocs, -e/-c bodies) are read with the JavaScript rules.
  if (/\b(?:node|tsx|deno|bun)\b/u.test(commands)) analyzeJavaScript(node, commands, context, cwd, true);
  node.edges.push(...shellEdges(commands, cwd, context));
}

function shellEdges(text, cwd, context) {
  const edges = [];
  const words = text
    .replace(/\$\{\{[^}]*\}\}/gu, " $expr ")
    .replace(/[;|&\n]+/gu, ` ${COMMAND_BREAK} `)
    .split(/[\s"'`=()<>]+/u)
    .filter(Boolean);
  const selectorAt = (index) => {
    let cursor = index;
    while (words[cursor] === "--") cursor += 1;
    const word = words[cursor];
    if (!word || word === COMMAND_BREAK || word.includes("$")) return ANY;
    return word.startsWith("-") ? ANY : word;
  };
  for (const [index, word] of words.entries()) {
    const value = word.replace(/^\.\//u, "").replace(/[,:]+$/u, "");
    if (!value || value === COMMAND_BREAK || value.startsWith("-") || value.includes("$")) continue;
    const target =
      resolveExact(joinPath(cwd, value), context.tracked) ?? resolveExact(joinPath(value), context.tracked);
    if (target) {
      edges.push({ to: target, via: `command ${value}`, selector: selectorAt(index + 1) });
    } else if (
      /^[\w.][\w./-]*\.[cm]?js$/u.test(value) &&
      context.manifests.has(cwd || ".") &&
      isIgnoredBuildOutput(context, joinPath(cwd, value))
    ) {
      edges.push({ to: packageSources(context, context.manifests.get(cwd || ".")), via: `built output ${value}` });
    }
  }
  for (let index = 0; index < words.length; index += 1) {
    if (!/^(?:pnpm|npm|yarn)$/u.test(words[index])) continue;
    let directory = cwd;
    const filters = [];
    let cursor = index + 1;
    while (cursor < words.length && words[cursor].startsWith("-")) {
      const flag = words[cursor];
      if (/^(?:--filter|-F)$/u.test(flag)) {
        filters.push(words[cursor + 1] ?? "");
        cursor += 2;
      } else if (/^(?:-C|--dir|--prefix)$/u.test(flag)) {
        directory = joinPath(cwd, words[cursor + 1] ?? ".");
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    if (words[cursor] === "run" || words[cursor] === "run-script") cursor += 1;
    while (cursor < words.length && words[cursor].startsWith("-") && words[cursor] !== "--") cursor += 1;
    const script = words[cursor];
    if (!script) continue;
    const directories = filters.length
      ? filters.flatMap((filter) => filterDirectories(filter, cwd, context))
      : [directory];
    for (const packageDirectory of directories) {
      const manifestPath = nearestManifest(packageDirectory, context);
      const manifest = manifestPath && context.files.get(manifestPath);
      if (manifest?.packageScripts && Object.hasOwn(manifest.packageScripts, script)) {
        edges.push({
          to: `${manifestPath}#scripts.${script}`,
          via: `script ${script}`,
          selector: selectorAt(cursor + 1),
        });
      }
    }
  }
  return edges;
}

// A git-ignored program inside a package is a build output of that package, so
// executing it executes the package's tracked sources. Other untracked paths
// are not followed.
function isIgnoredBuildOutput(context, candidate) {
  if (!context.ignored.has(candidate)) {
    const result = spawnSync("git", ["check-ignore", "-q", "--no-index", "--", candidate], {
      cwd: context.repoRoot,
      windowsHide: true,
    });
    context.ignored.set(candidate, result.status === 0);
  }
  return context.ignored.get(candidate);
}

// An untracked program inside a package is a build output of that package, so
// executing it executes the package's tracked sources.
function packageSources(context, manifestPath) {
  const file = context.files.get(manifestPath);
  const id = `${manifestPath}#sources`;
  if (file.subNodes.has(id)) return id;
  const node = newNode(id);
  const directory = path.posix.dirname(manifestPath);
  const prefix = directory === "." ? "" : `${directory}/`;
  for (const candidate of context.tracked) {
    if (!candidate.startsWith(prefix) || !JS_EXTENSIONS.includes(path.posix.extname(candidate))) continue;
    if (nearestManifest(path.posix.dirname(candidate), context) !== manifestPath) continue;
    node.edges.push({ to: candidate, via: "package source" });
  }
  file.subNodes.set(id, node);
  return id;
}

function nearestManifest(directory, context) {
  let current = directory || ".";
  for (;;) {
    if (context.manifests.has(current)) return context.manifests.get(current);
    if (current === ".") return undefined;
    current = path.posix.dirname(current);
  }
}

function filterDirectories(filter, cwd, context) {
  const cleaned = filter
    .replace(/^\.\.\./u, "")
    .replace(/\.\.\.$/u, "")
    .replace(/^\{(.*)\}$/u, "$1");
  if (cleaned.startsWith(".")) return [joinPath(cwd, cleaned)];
  if (cleaned.includes("*")) {
    const pattern = new RegExp(`^${cleaned.split("*").map(escapeRegExp).join(".*")}$`, "u");
    return [...context.packages].filter(([name]) => pattern.test(name)).map(([, record]) => record.directory);
  }
  const record = context.packages.get(cleaned);
  return record ? [record.directory] : [];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// ---------------------------------------------------------------------------
// Per-grammar analysis.

function analyze(file, context) {
  const directory = path.posix.dirname(file.path);
  switch (file.grammar) {
    case "javascript":
    case "declaration":
      analyzeJavaScript(file, file.text, context, directory);
      return;
    case "shell":
      analyzeShell(file, file.text, context, directory);
      return;
    case "dockerfile":
      analyzeDockerfile(file, context);
      return;
    case "yaml":
      analyzeYaml(file, context);
      return;
    case "terraform":
      analyzeTerraform(file, context);
      return;
    case "json":
      for (const [name, command] of Object.entries(file.packageScripts ?? {})) {
        const node = subNode(file, `scripts.${name}`);
        node.forwardsSelector = true;
        analyzeShell(node, command, context, directory);
      }
      return;
    case "unsupported":
      file.genericShape = GENERIC_CLIENT_SHAPE.test(file.text);
      return;
    default:
  }
}

function subNode(file, key) {
  const id = `${file.path}#${key}`;
  // Sub-nodes are entrypoints or script targets in their own right; the file
  // does not execute them merely by being read or referenced.
  if (!file.subNodes.has(id)) file.subNodes.set(id, newNode(id));
  return file.subNodes.get(id);
}

function addRoot(node, location) {
  if (!node.roots.includes(location)) node.roots.push(location);
}

function analyzeDockerfile(file, context) {
  const logical = file.text.replace(/\\\r?\n/gu, " ");
  for (const [index, line] of logical.split(/\r?\n/u).entries()) {
    const instruction = /^\s*(RUN|CMD|ENTRYPOINT)\s+(.*)$/iu.exec(line);
    if (!instruction) continue;
    const kind = instruction[1].toUpperCase();
    const body = instruction[2].trim().startsWith("[") ? (parseJson(instruction[2]) ?? []).join(" ") : instruction[2];
    const node = subNode(file, `${kind}:${index + 1}`);
    // Build steps hold no runtime Secret; the image command runs in the pod.
    addRoot(node, kind === "RUN" ? "image-build" : `pod:${MANAGED_AUTHORITY}`);
    analyzeShell(node, body, context, ".");
  }
}

function analyzeYaml(file, context) {
  let documents;
  try {
    documents = parseAllDocuments(file.text, { uniqueKeys: false, logLevel: "error" });
  } catch {
    documents = undefined;
  }
  if (!documents || documents.some((document) => document.errors.length > 0)) {
    file.grammar = "unsupported";
    file.genericShape = GENERIC_CLIENT_SHAPE.test(file.text);
    return;
  }
  const directory = path.posix.dirname(file.path);
  for (const [documentIndex, document] of documents.entries()) {
    const value = document.toJS({ maxAliasCount: -1 });
    if (!value || typeof value !== "object") continue;
    if (value.jobs && typeof value.jobs === "object" && Object.hasOwn(value, "on")) {
      analyzeWorkflow(file, value, context);
    } else if (value.runs && typeof value.runs === "object") {
      analyzeAction(file, value.runs, directory, context);
    } else {
      // Compose services run local containers; any other command-bearing
      // YAML (chart values, manifests) runs in a cluster pod with Secret URLs.
      const location =
        value.services && typeof value.services === "object" ? "compose-container" : `pod:${MANAGED_AUTHORITY}`;
      let commandIndex = 0;
      walkCommandKeys(value, (command) => {
        const node = subNode(file, `document${documentIndex}.command${commandIndex++}`);
        addRoot(node, location);
        analyzeShell(node, command, context, ".");
      });
    }
  }
}

function walkCommandKeys(value, visit) {
  if (Array.isArray(value)) {
    for (const item of value) walkCommandKeys(item, visit);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (["command", "args", "entrypoint", "run", "script"].includes(key)) {
      if (typeof child === "string") visit(child);
      else if (Array.isArray(child) && child.every((item) => typeof item === "string")) visit(child.join(" "));
      else walkCommandKeys(child, visit);
    } else {
      walkCommandKeys(child, visit);
    }
  }
}

function analyzeWorkflow(file, workflow, context) {
  const workflowDirectory = workflow.defaults?.run?.["working-directory"] ?? ".";
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    if (!job || typeof job !== "object") continue;
    const node = subNode(file, `jobs.${jobId}`);
    addRoot(node, "github-runner");
    if (typeof job.uses === "string") addUsesEdge(node, job.uses, context);
    const jobDirectory = job.defaults?.run?.["working-directory"] ?? workflowDirectory;
    for (const step of Array.isArray(job.steps) ? job.steps : []) {
      if (!step || typeof step !== "object") continue;
      if (typeof step.uses === "string") addUsesEdge(node, step.uses, context);
      if (typeof step.run === "string")
        analyzeShell(node, step.run, context, joinPath(step["working-directory"] ?? jobDirectory));
      if (typeof step.with?.script === "string") analyzeJavaScript(node, step.with.script, context, ".");
    }
  }
}

function analyzeAction(file, runs, directory, context) {
  if (typeof runs.main === "string") addEdge(file, joinPath(directory, runs.main), "action main", context);
  if (typeof runs.image === "string" && !runs.image.includes("://")) {
    addEdge(file, joinPath(directory, runs.image), "action image", context);
  }
  for (const step of Array.isArray(runs.steps) ? runs.steps : []) {
    if (!step || typeof step !== "object") continue;
    if (typeof step.uses === "string") addUsesEdge(file, step.uses, context);
    if (typeof step.run === "string") analyzeShell(file, step.run, context, joinPath(step["working-directory"] ?? "."));
  }
}

function addEdge(node, target, via, context) {
  if (context.tracked.has(target)) node.edges.push({ to: target, via });
}

function addUsesEdge(node, uses, context) {
  if (!uses.startsWith("./")) return;
  const target = joinPath(uses.split("@")[0]);
  const resolved = [target, `${target}/action.yml`, `${target}/action.yaml`].find((option) =>
    context.tracked.has(option),
  );
  if (resolved) node.edges.push({ to: resolved, via: `uses ${uses}`, uses: true });
}

function analyzeTerraform(file, context) {
  const code = file.text.replace(/("(?:\\.|[^"\\\n])*")|#[^\n]*|\/\/[^\n]*/gu, (match, string) => string ?? "");
  const directory = path.posix.dirname(file.path);
  scanDowngrades(code, file.facts, file.path);
  let index = 0;
  for (const block of code.matchAll(/provisioner\s+"local-exec"\s*\{/gu)) {
    const body = code.slice(block.index, matchingClose(code, block.index + block[0].length - 1));
    const workingDirectory = /working_dir\s*=\s*"([^"]*)"/u.exec(body)?.[1];
    const moduleDirectory = (value) => value.replace(/\$\{path\.(?:module|root|cwd)\}/gu, directory);
    const cwd = workingDirectory ? joinPath(moduleDirectory(workingDirectory)) : directory;
    const heredoc = /command\s*=\s*<<-?(\w+)\n([\s\S]*?)\n\s*\1/u.exec(body);
    const quoted = /command\s*=\s*"((?:\\.|[^"\\])*)"/u.exec(body);
    const node = subNode(file, `local-exec${index++}`);
    addRoot(node, `terraform-runner:${MANAGED_AUTHORITY}`);
    const command = heredoc?.[2] ?? quoted?.[1];
    if (command === undefined) {
      node.genericShape = true;
      continue;
    }
    analyzeShell(node, moduleDirectory(command), context, cwd);
  }
}

// ---------------------------------------------------------------------------
// Owners, authority, reachability and classification.

function allNodes(files) {
  return [...files.values()].flatMap((file) => [file, ...file.subNodes.values()]);
}

function nodeById(files, id) {
  const hash = id.indexOf("#");
  if (hash < 0) return files.get(id);
  return files.get(id.slice(0, hash))?.subNodes.get(id);
}

function markOwners(files) {
  const seamOwners = [...files.values()].filter((file) => file.facts.definesSeam);
  const trustOwners = [...files.values()].filter((file) => file.facts.definesTrustConfig);
  for (const file of seamOwners) file.seamOwner = seamOwners.length === 1 ? "unique" : "duplicate";
  for (const file of trustOwners) file.trustOwner = trustOwners.length === 1 ? "unique" : "duplicate";
  const forwards = (file, owner, seen = new Set()) => {
    if (!file || seen.has(file.path)) return false;
    seen.add(file.path);
    return Boolean(file[owner]) || file.facts.reExports.some((target) => forwards(files.get(target), owner, seen));
  };
  for (const node of allNodes(files)) {
    node.importsSeam = node.facts.valueImports.some((target) => forwards(files.get(target), "seamOwner"));
    node.importsTrust = node.facts.valueImports.some((target) => forwards(files.get(target), "trustOwner"));
  }
}

// A workflow job holds managed authority when its steps (through local actions
// and the commands they run) reach the canonical runner URL producer.
function markAuthority(files) {
  const producers = new Set(
    [...files.values()].filter((file) => file.facts.definesRunnerProducer).map((file) => file.path),
  );
  for (const node of allNodes(files)) {
    if (!node.roots.includes("github-runner")) continue;
    // Follow what the job executes (local actions, package scripts, commands),
    // not the import graph of the programs it runs.
    const seen = new Set([node.path]);
    const queue = [node];
    let holds = false;
    while (queue.length > 0 && !holds) {
      const current = queue.shift();
      for (const edge of current.edges) {
        if (producers.has(edge.to)) holds = true;
        const executes = edge.uses || /^(?:script|command|action) /u.test(`${edge.via} `);
        const target = nodeById(files, edge.to);
        if (!executes || !target || seen.has(edge.to)) continue;
        seen.add(edge.to);
        queue.push(target);
      }
    }
    node.roots = [holds ? `github-runner:${MANAGED_AUTHORITY}` : "github-runner"];
  }
}

// Breadth-first reachability keyed by (node, command selector): a dispatch
// table entry is followed only for the command that selected it, and package
// scripts forward the arguments they were invoked with.
function traverse(files, isStart, fromTests) {
  const states = new Map();
  const queue = [];
  const visit = (id, selector, parent, via, locations) => {
    const key = `${id}\u0000${selector}`;
    const existing = states.get(key);
    if (!existing) {
      states.set(key, { id, selector, parent, via, locations: new Set(locations) });
      queue.push(key);
      return;
    }
    const before = existing.locations.size;
    for (const location of locations) existing.locations.add(location);
    if (existing.locations.size !== before) queue.push(key);
  };
  for (const node of allNodes(files)) {
    if (!isStart(node)) continue;
    const locations = fromTests ? ["test-runner"] : node.roots;
    visit(node.path, ANY, undefined, fromTests ? "test" : `entrypoint ${locations.join("+")}`, locations);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const state = states.get(queue[index]);
    const node = nodeById(files, state.id);
    for (const edge of node?.edges ?? []) {
      if (edge.dispatchKey !== undefined && state.selector !== ANY && state.selector !== edge.dispatchKey) continue;
      // Reachability follows test-library files too; their exemption is a
      // classification decision made after managed reachability is known.
      const target = nodeById(files, edge.to);
      if (!target) continue;
      const selector =
        edge.selector && edge.selector !== ANY
          ? edge.selector
          : node.forwardsSelector && edge.selector === ANY
            ? state.selector
            : ANY;
      visit(edge.to, selector, queue[index], edge.via, state.locations);
    }
  }
  const nodes = new Map();
  for (const [key, state] of states) {
    const entry = nodes.get(state.id) ?? { key, locations: new Set() };
    for (const location of state.locations) entry.locations.add(location);
    nodes.set(state.id, entry);
  }
  return {
    has: (id) => nodes.has(id),
    locations: (id) => [...(nodes.get(id)?.locations ?? [])],
    chain: (id) => {
      const chain = [];
      let key = nodes.get(id)?.key;
      while (key && chain.length < 16) {
        const state = states.get(key);
        chain.unshift(`${state.id} (${state.via})`);
        key = state.parent;
      }
      return chain;
    },
  };
}

function holdsManagedAuthority(location) {
  return location.endsWith(`:${MANAGED_AUTHORITY}`);
}

function classify(file, reach) {
  const base = { path: file.path, grammar: file.grammar };
  if (!file.readable) return { ...base, class: "INDETERMINATE", reasons: ["unreadable-tracked-file"] };
  if (file.grammar === "data") return { ...base, class: "data-only" };
  if (file.grammar === "rust" || file.grammar === "rust-client-manifest") {
    if (file.rustClass) return { ...base, class: file.rustClass };
    if (file.grammar === "rust-client-manifest" || rustDriver.test(file.text) || GENERIC_CLIENT_SHAPE.test(file.text)) {
      return { ...base, class: "INDETERMINATE", reasons: ["unrecognized-rust-client"], reachability: [] };
    }
    return { ...base, class: "no-client" };
  }
  const nodes = [file, ...file.subNodes.values()];
  if (file.grammar === "unsupported") {
    return file.genericShape
      ? { ...base, class: "INDETERMINATE", reasons: ["client-shape-in-unsupported-grammar"] }
      : { ...base, class: "no-client" };
  }
  const facts = {
    driverImports: nodes.flatMap((node) => node.facts.driverImports.map((entry) => ({ ...entry, node }))),
    cliSites: nodes.flatMap((node) => node.facts.cliSites),
    downgrades: nodes.flatMap((node) => node.facts.downgrades),
    copiedParser: nodes.some((node) => node.facts.copiedParser),
    seamCalls: nodes.some((node) => node.facts.seamCalls && node.importsSeam),
    trustCalls: nodes.some((node) => node.facts.trustCalls && node.importsTrust),
    rawConnectionKey: nodes.some((node) => node.facts.rawConnectionKey),
    genericShape: nodes.some((node) => node.genericShape),
  };
  const hasShape =
    facts.driverImports.length > 0 ||
    facts.cliSites.length > 0 ||
    facts.downgrades.length > 0 ||
    facts.copiedParser ||
    facts.seamCalls ||
    facts.trustCalls ||
    facts.genericShape ||
    file.seamOwner ||
    file.trustOwner;
  if (!hasShape) return { ...base, class: "no-client" };
  const reachedNodes = nodes.filter((node) => reach.operational.has(node.path));
  const locations = [...new Set(reachedNodes.flatMap((node) => reach.operational.locations(node.path)))].sort();
  const authority = (node) => reach.authority.has(node.path);
  const member = {
    ...base,
    // A member no static entrypoint reaches runs only when an operator invokes it.
    locations: locations.length > 0 ? locations : ["operator-invoked"],
    reachability: reachedNodes.length > 0 ? reach.operational.chain(reachedNodes[0].path) : [],
  };
  // A test-library file is exempt only while no managed entrypoint runs it.
  if (file.testTool && !nodes.some(authority)) return { ...member, class: "test-tool", locations: ["test-runner"] };
  if (facts.genericShape) return { ...member, class: "INDETERMINATE", reasons: ["unrecognized-local-exec-command"] };
  if (file.seamOwner === "duplicate" || file.trustOwner === "duplicate") {
    return { ...member, class: "INDETERMINATE", reasons: ["duplicate-trust-owner"] };
  }
  const owner = Boolean(file.seamOwner || file.trustOwner);
  const trustClient = facts.trustCalls && !facts.rawConnectionKey;
  const reasons = facts.downgrades.map((downgrade) => `tls-downgrade ${downgrade.shape}`);
  if (facts.copiedParser && !owner && !trustClient) reasons.push("copied-parser");
  const bypassing = facts.driverImports.filter((entry) => !owner && !trustClient && authority(entry.node));
  if (bypassing.length > 0) reasons.push("seam-bypass-driver");
  for (const site of facts.cliSites) {
    if (site.admitted || !authority(nodeOf(nodes, site.origin))) continue;
    // A container exec is exempt only with local-socket evidence: no named connection target.
    if (!site.inContainer) reasons.push(`bare-postgres-cli ${site.command}`);
    else if (site.connectionTarget) reasons.push(`in-container-cli-target ${site.command}`);
  }
  const authorityChain = [
    ...bypassing.map((entry) => entry.node),
    ...facts.cliSites.map((site) => nodeOf(nodes, site.origin)),
  ].find(authority);
  if (reasons.length > 0) {
    return {
      ...member,
      class: "unsafe",
      reasons: [...new Set(reasons)],
      reachability: authorityChain ? reach.authority.chain(authorityChain.path) : member.reachability,
    };
  }
  if (file.seamOwner) return { ...member, class: "validated-seam-owner" };
  if (file.trustOwner) return { ...member, class: "scheduled-trust-owner" };
  if (trustClient && facts.driverImports.length > 0) return { ...member, class: "scheduled-trust-client" };
  if (facts.driverImports.length > 0 || facts.cliSites.some((site) => !site.inContainer && !site.admitted)) {
    if (reachedNodes.length > 0) return { ...member, class: "runner-local-tool" };
    if (reach.tests.has(file.path)) {
      return {
        ...member,
        class: "test-support",
        locations: ["test-runner"],
        reachability: reach.tests.chain(file.path),
      };
    }
    return { ...member, class: "local-tool" };
  }
  if (facts.seamCalls) return { ...member, class: "validated-seam-consumer" };
  if (facts.cliSites.some((site) => site.admitted)) return { ...member, class: "seam-admitted-cli" };
  if (facts.cliSites.length > 0) return { ...member, class: "in-container-cli" };
  if (facts.trustCalls) return { ...member, class: "scheduled-trust-consumer" };
  return { ...member, class: "INDETERMINATE", reasons: ["unclassified-client-shape"] };
}

function nodeOf(nodes, id) {
  return nodes.find((node) => node.path === id) ?? nodes[0];
}

// ---------------------------------------------------------------------------

export function managedPostgresClientPolicyFailures(report) {
  const failures = [];
  if (report.handled + report.indeterminate !== report.total) failures.push("partition-mismatch");
  if (report.scanned !== report.total) failures.push("unscanned-tracked-files");
  if (report.trustAnchors.validatedSeam.length !== 1) failures.push("validated-seam-not-unique");
  if (report.trustAnchors.runnerUrlProducer.length !== 1) failures.push("runner-url-producer-not-unique");
  if (report.indeterminate > 0) failures.push("indeterminate-members");
  if (report.unsafe > 0) failures.push("unsafe-members");
  return failures;
}

function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  if (args.some((arg, index) => arg !== "--out" && index !== outIndex + 1) || (outIndex >= 0 && !args[outIndex + 1])) {
    throw new Error("Usage: managed-postgres-client-policy.mjs [--out <path>]");
  }
  const out = outIndex >= 0 ? args[outIndex + 1] : "artifacts/managed-postgres-client-policy/inventory.json";
  const report = scanManagedPostgresClientPolicy();
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `managed-postgres-client-policy ${report.derivation.version} at ${report.derivation.head}: scanned ${report.scanned}/${report.total}; ` +
      `HANDLED ${report.handled} + INDETERMINATE ${report.indeterminate} = ${report.handled + report.indeterminate}; ` +
      `unsafe ${report.unsafe}; members ${report.members.length}; artifact ${out}`,
  );
  console.log(
    `classes: ${Object.entries(report.classes)
      .map(([name, count]) => `${name}=${count}`)
      .join(" ")}`,
  );
  for (const member of report.members.filter((entry) => entry.class === "unsafe" || entry.class === "INDETERMINATE")) {
    console.error(`${member.class}: ${member.path}: ${(member.reasons ?? []).join("; ")}`);
    if (member.reachability.length > 0) console.error(`  reached: ${member.reachability.join(" -> ")}`);
  }
  const failures = managedPostgresClientPolicyFailures(report);
  if (failures.length > 0) {
    console.error(`managed-postgres-client-policy failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  acquireHeavySlot("script-battery");
  main();
}
