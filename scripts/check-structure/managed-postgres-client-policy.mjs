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
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import { acquireHeavySlot } from "../lib/heavy-slot.mjs";
import { CLI_NAMES, scanRustPostgresClients } from "./rust-postgres-client-rule.mjs";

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
  owner: "67d9bc3d28f6759a811d291ff48376be1bf665135846520c0ef26d1c27aab8f7",
  readers: [
    {
      manifest: "98f1caba62aaaf7f4c1b6ae7f3039aafaf1e9828fea19c5dcb22939d2a4162ec",
      statements: {
        "src/lib.rs": "ee455ab09a932e1ab32e25051426bce7ef367fe48aed0f3bbbaed67aeb7910fe",
        "src/admission.rs": "c70420bdd8822349820b05fc7e1cd5487eb6b7f78e54d8666cb935f25ef443ef",
        "../search-paging/Cargo.toml": "94bd9c6bf14cbf939ebb6898627d07f5b0a227a826b3f3edcfb802abac224cdd",
        "../search-paging/src/lib.rs": "18fe91d4c8b04a5b8f3c9b9ea810af0beb9a51a8f4bef3f1dffcfb3e62ab0ad4",
        "../search-paging/src/cursor.rs": "8645bc2b4f79e2c0b888d8f029af54b3800b6482e7134cae5d69a307edb53e1b",
        "../search-paging/src/bulk_cart.rs": "fce2d7daf7918dd5cecaa244266171f7364005be14c0c526a571e371624401a0",
        "../search-paging/src/lexical.rs": "13ddde0e74de92d9a827ac852127faa8b0f3a48f9ffe6a5dfb3b963a75886c45",
        "../search-paging/src/lexical/correction.rs":
          "ebdd11abeb9defcea5bdb726ea7b4d5aad6d595e656c27527f45f9ccf1f0d42b",
        "../search-paging/src/lexical/execute.rs": "270be91c206b8139e525e576556aa9b9f4d7873223238ab700c1ea83e650c500",
        "../search-paging/src/lexical/facet_groups.rs":
          "26eca612259c1b9c53e40b1f25e2b002603d1698b5b9e8e5893bbc04cd7b9604",
        "../search-paging/src/lexical/facets.rs": "0a160b85407c31bf179b3fbe409385348aac54cbb4ad907750462905504ec514",
        "../search-paging/src/lexical/filters.rs": "37ecb19e7387290f665e09c6297a0fffe86920754e048f606a1a3432d1dc1df8",
        "../search-paging/src/lexical/interpretation.rs":
          "88326425481c0dceb38727e3fcba12448e584ab2a2faa3c06c74407cf7cbd8f7",
        "../search-paging/src/lexical/page.rs": "425ba3ca74820f08d43c4dc42b0f9b9c404a5bdf2cbfd728bcaa8b89b258ef73",
        "../search-paging/src/lexical/recovery.rs": "7b5751036f67aff811f3c1d6580348274c02cb5c73c19a25f87e1c2d28c90482",
        "../search-paging/src/lexical/retrieve.rs": "655354063114680792b511298821083499ee8a4909902ff2ed41f998287413c5",
        "../search-paging/src/lexical/semantic.rs": "d5b391a229f3cce7536c54eb3c0f68b2dc1b79bb92e8bbb6e701b7d0bd5b7226",
        "../search-paging/src/lexical/structured.rs":
          "8eaf100f0166d68e62d53a10696e322d362418da1f1166ade5b8d74b55dbc842",
        "../search-paging/src/lexical/text.rs": "74851971b191c0e856416b1d98f73c597eb4fa856842e333c91a59d757881ce4",
        "../search-paging/src/lexical/text_unicode17.rs":
          "6649ccb2a6a1b05a2ffff5a51d46bf91ef9a9b4ac49936b96c440e993abbc4cb",
        "../search-postgres-parameters/Cargo.toml": "8f8fb0d18a6fcc37da26473409627913265948b3d306ea0af844b3545c400ac5",
        "../search-postgres-parameters/src/lib.rs": "826a210c4d333c405eadb012471e4593fa95987cc221feb8eb5f11d78665a220",
        "../search-postgres-parameters/src/read_port.rs":
          "dc9e4380540fe3ab02c1e0b255ca26dacd1f76c1b27b8fade26817f940292149",
        "../search-postgres-parameters/src/hydration.rs":
          "2387855609f94240d663bac2906ff4807aface9bc1b6fad6c9a1703e311f9358",
        "../search-postgres-parameters/src/items.rs":
          "5d37d437918b54c8de2bb46e8de4b03c85c09ad0b70af48f4b780b519560f557",
        "../search-postgres-parameters/src/rows.rs": "d2ef2aeae02b940840d6e9557b284f631245c52072084ca0b0218808610d7781",
        "../../api/search-request/Cargo.toml": "5a1575ab66b326b642f06a2a7ee84ccd6812c6dd81d685bc1c6241ec26ceb1cd",
        "../../api/search-request/src/lib.rs": "9090c78fcfcb3f8191a0199bb799e9c0913b5e1c5adb889170e48324b8cff29e",
        "../../api/search-request/src/http.rs": "b05fc876aef88d827214329bc7172a6605fc90c920e8f63d7108e7c02edf659a",
        "../../api/search-request/src/read.rs": "a3fa6285ea47f62a7afcdd6ba175a4fe69a33be464ed26c9af91a064cf6f72b5",
      },
      consumers: {
        "src/postgres.rs": "bb493cd1b70021c1ee3c501dfeeb27e5eb936f41cf489c19ea5e4c7595070065",
        "examples/native_search_parity.rs": "e16a4db8a27de94fe23d3c44269090fd2bbe051c1bec814f5dd666d6f7fe52c6",
      },
    },
    {
      manifest: "cca6563f0a03e232d69b54d96089d9339f899847a4eee935298751d65174f108",
      statements: {
        "src/lib.rs": "6493b34fb6afba6c1b2d7bfe0f38a2c2c35e9e636dfe2676cad4ee05217847cb",
        "src/sql/source.sql": "3a493ae8b84e6c363c50f26854ab4f40ff8a2a86740dcc66b1e31168a60179eb",
        "src/sql/semantic.sql": "f6c08e62b6024032eb9c310e048c081f66674fea9057561110d54c9a59148d04",
        "src/sql/category.sql": "a297bfe246475e89aaebf5b15e75915a9a63f44fd85cf0df1a36be7f75853e8e",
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
        "src/lib.rs": "1c2f99d52c72b2e956658a58455808a69e052d31004d5517f03f90bf09752466",
      },
      consumers: {
        "src/postgres.rs": "9a1d276ea5f4e7a891108993c526f18894508a6d96cd68974a26dab2e88597b3",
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
  manifest: "a2d799be38a691c7373f41e8cdca6811bb541d725f64045c59f4a9805a013708",
  statements: {
    "src/recovery.rs": "8e210d5e4370357fa4a4b73f2f1c81b2f48786cd3f751fa01759298bf2c9fe84",
    "src/lib.rs": "9175937a37ef8467a3e9aef8ea86af4b79077e246165d7ae5ca6a597fcfccf50",
    // The append lock, stream heads, stream names and commit notice every native writer shares.
    "src/event_store.rs": "f08506c30a13d040bd097cc8d4935c3609081fa9bba749c108335e1cafa898d4",
    // Product Measure Publication checks, assembly and digest.
    "src/measures.rs": "590593e69b16eb3efbbf0e78d0334cf12dfc7ecc17d2c5d34222a6c69f1e13c0",
    // Decides stored realtime payload text and topic normalization.
    "src/js.rs": "d130e2bfcc4a3179299525eef92b084b57c4761ea4a53fbbd9210a96b822d365",
    // Decides the package plan an order or a shipment stores.
    "src/package_plan.rs": "60a64a2d0db83ada59491cc14d61e245d1b00fb53d37ba47b334295a5f587d2b",
    // Reads and renders stored times as JavaScript does.
    "src/time.rs": "ac5d1091c6b4a435a8ec1d7eade888f885beb036a8e7a80c7c99845943965f8c",
    "../../event-core-postgres/native-read-model/Cargo.toml":
      "80cbb4f1dec404abddcc6a1ed1126f0b620b97ec42074f2330cd0662fe477b64",
    "../../event-core-postgres/native-read-model/src/lib.rs":
      "33ce5c4a101c1394139e8d9019e1984cb47a3d5bcfe21379cb1d0c69bcac30fd",
    "../../event-core-postgres/native-read-model/src/event_page.rs":
      "669c0fd6f248474e6bf673ff9e96c068bb6edfe2492d3956c42c2924c0c7e49c",
    "../../bounded-context-runtime/native/Cargo.toml":
      "9033df2a4ee17b03796553186ef034da0c769576586cb51a82e6bd468bc9c28b",
    "../../bounded-context-runtime/native/src/lib.rs":
      "ec3f70db9f711f464998e4ef5d91ea326e64e8f58bd091f8a86b588e0cd84ccf",
    "../../bounded-context-runtime/native/src/subscription_application.rs":
      "71b4204e4d857d3c0ec6035d86dd93a5f8977aee02a070b383ffb87fd91b0c89",
    "../../bounded-context-runtime/native/src/subscription_application_transaction.rs":
      "798074f359ae24b0857fded3239f8ae1110ea8440bd73b23218c08bde3dbe94c",
    "../../bounded-context-runtime/native/src/subscription_checkpoint.rs":
      "d01578d5b33f3b11e70933c6455a126ff7f6e8736b70e290dcf46c4da4142d06",
    "../../bounded-context-runtime/native/src/subscription_failure.rs":
      "dfb3ab33fd0a5d0cd9e736d07b37b0f36f57b1153db5e6e6e091345f8d27ea29",
    "../../bounded-context-runtime/native/src/subscription_page_transaction.rs":
      "b6946229078b3bad2b540e9f407418b2eed21960746f649a67a8fc6a934531e1",
    "../../bounded-context-runtime/native/src/subscription_poison.rs":
      "b5320682e83fe641c74be2ba1d048c540973e64c204370de28e1f8c9850aee4f",
    "../../bounded-context-runtime/native/src/subscription_replay.rs":
      "c3db2f2d7adb5b0434a6602319215b8163e809c7cf846fbbeaaa5bd4713c00e1",
    "../../bounded-context-runtime/native/src/subscription_stream.rs":
      "5bf113f567497a01f43ff271632225ba48e04490f104d6a9033785a307733cd0",
    "../../bounded-context-runtime/native/src/subscription_stream_retry.rs":
      "c4851e1456b26ff4e8d6e4321fb690f079520d6d8cec05eccc201cfc74dbfa57",
    "../../platform-runtime/native/Cargo.toml": "abb130f39232d449058e4764ccc22814eccd7490f9d38d657d7199a27ec36363",
    "../../platform-runtime/native/src/lib.rs": "80b4f8faf7ee05d86048836f4730b390256c93e8b73c6e3c9d56ac91a2df1236",
    "../../platform-runtime/native/src/worker_lease.rs":
      "bf361e2bb05b7a11585aafb397f0ee9fe2ab45a52448b7913197fcb04de0ab21",
    "../../platform-runtime/native/src/held_worker_lease.rs":
      "e7e6989a39c5ea8e78867d89bc1bc774ec6799a6fe7f60a7f8cf0a7564fed17b",
    "../../platform-runtime/native/src/worker_lease_session.rs":
      "59ad24e552945f692ba38aad575d8851043b94449e282a4c2e8e768d33e749f2",
    // The durable job stores' statements, and the status events a job's readers are told.
    "../../platform-runtime/native/src/durable_job_acquire.rs":
      "9813e066021533983e1ceb3b7c4ef3d0312e93c166aa0749a2fe3c971f8164cf",
    "../../platform-runtime/native/src/durable_job_lane.rs":
      "c1b65bcd0595c07b552e52be48f30e3013d665dcec4818d502d9cc02da872188",
    "../../platform-runtime/native/src/durable_job_postgres.rs":
      "c17d9a64ea5e95ec2301bb225220e85b457e78fc779f2000611a3a6300115841",
    "../../platform-runtime/native/src/durable_job_snapshot.rs":
      "fa131eb3ecc24bb07826091419375a0d1700618030c3a9bc56d7ece117b672e8",
    "../../platform-runtime/native/src/durable_job_work_units.rs":
      "217ea16b80ba8985ca90e3c6c9cb45e84f89b4da7e5946737d88d6371ebc4770",
  },
  consumers: {
    "src/postgres/recovery.rs": "97f04b817007e1e1be8ac209b78e07ff6e5be12caaaa61c265eb63c9101dfb61",
    "src/postgres/retry.rs": "968ff3ea99bf7e9ec2e585892476a39d1f0f060abc5ecf9771a0de02c3b30834",
    // How long a pass and each of its statements may take.
    "src/postgres/clock.rs": "972659e5342bb52eae4e36ba3fd565bb9f138cb89b5ae7d0a4dcab07c2173444",
    "src/pass.rs": "8d9bfa1d015eb98ab6904787c17d5e7005373cc9084e529d1cce9255e6cd1d1a",
    "src/postgres.rs": "b66f8d26e4510a7731aa642f0b241202f8a03b51fde5ed7969258e36e261f92a",
    // Census only: copies a group's reference tables from a read-only source into the target.
    "src/postgres/reference.rs": "49dc4da361152ec8097627951d3bf197ece6ddd69ed66febaba5e6cd74332cf6",
    "src/postgres/row.rs": "f69e4ffc24f9bd412e7b0ef05548bb7cf227fcfc4c393927f91dea8f6af00ea2",
    // Stages and assembles Product Measure Publications for a consumer.
    "src/postgres/measures.rs": "cfbb4870c477e639bc22452a2042080c614ff66208d30d24a5331c2eebe28d13",
    "src/postgres/realtime.rs": "9d4f56cc830f38fa2f2822738b3870a42afa1b307395896f88ba49e7d9443e97",
    "src/postgres/source.rs": "480fa40ca3386b9976312c50b747d98206a792f41c2b4d8c43ffa11f1490796f",
    // A projection's constants and handlers without its type.
    "src/postgres/member.rs": "c0d1d042800dd1868da54a912021f9a3c47808ebf6caa0df6f2c652cb588592b",
    "src/postgres/target.rs": "d1c750d5c9c5d69d830e7ff5928a1731b916db7f4a9feea60e53406ad311c658",
    // Reads what is stored of a context's groups in one statement, for a worker whose groups rest.
    "src/postgres/idle.rs": "5dcb22f40e107829c888147b1e14c705437d66cc1fb9a5431d0feda78439f8d9",
    "src/postgres/lease.rs": "3ba623a3e5f3dba128db567ddc24d32fbf582449e08373049509a96fdb1ed993",
    // Runs a scheduled job's due items under its lease and schedule row.
    "src/postgres/job.rs": "65c6f70c48f8d500fae3fadb6149c861ddd41fd57ce272dbd70a1f46106afcd1",
    // Runs a job that deletes old rows in batches from several contexts.
    "src/postgres/sweeps.rs": "ac1dd8c5452c019effe3510e8d7fdb0bf91628ced6fadd7e0205bd107adae540",
    // Runs a job in batches until nothing it looks for is left.
    "src/postgres/drain.rs": "392f6d960c0cc31f4ebd3f98f051f5eb1ed9a990b6243e297f369294eb563200",
    // Runs a job of fixed tasks over several contexts, and deletes ended durable jobs.
    "src/postgres/tasks.rs": "b9d821edabed1c76c3373008e4db71df8f3144a34cf69ba463357e117d6be50c",
    // Runs a job whose items each move through several contexts' databases.
    "src/postgres/handoffs.rs": "02453931ec3fa7175b1e8cd0b0997bfc44a97340623524b6ac9b9e441c9004d9",
    // Ends a request whose preparation stopped, and releases what it reserved.
    "src/postgres/terminal_recovery.rs": "b9f593fbe2eeb1220b3c8106a80903ca5947d8d59b4290415df0b47e2a91447e",
    // Runs a job that calls something outside the database between its transactions.
    "src/postgres/steps.rs": "04575ac667f4a47b5b9f5b142160704cb9df9f4aec6a862e46df2ec795146896",
    // Works through the jobs people and programs ask for in a context's own job tables.
    "src/postgres/lane.rs": "e3701f930cfc62f0828d16d20e9e67ff147824c2e3de57b92def3eaa97f087ca",
    // Runs two lanes over the tables the parity test creates.
    "examples/durable_job_lane_runner_parity.rs": "0cec0d5ceedfd42240e91ac5cc6cf78b3aa39ac1f351df162e6022059c383f0f",
    // Runs two groups into their time limit on the tables the parity test creates.
    "examples/pass_deadline_runner_parity.rs": "9ad1e41acfe5d9395726fc7fbb281878decbd815d82dcb9c860ac6486a357949",
    // Appends the batches the parity test names to the event store it creates.
    "examples/append_batch_runner_parity.rs": "d5b62a40867f1803734791a6fa44ba5b6523227e6c4028e11621d4d2a42edcd1",
    // Runs a group's member subscriptions under its one lease.
    "src/postgres/group.rs": "be5446dcb211a2e237e55feb09be8b2d2d8543e952d50d6b2150a4b1fdab5611",
    // Recovers and retries a group's member subscriptions under its one lease.
    "src/postgres/group_recovery.rs": "d024f871674ec97c9b348c84688ffe4626593b49b64c0af3ce6203fd2375eaf9",
    // A reaction's read of one target stream and its append to it.
    "src/postgres/append.rs": "c03f839a12040dd2af9eb4992d2f58478343b1677c164cbce90842f981cee4d5",
    // A read-only session on each further database a runner reads or settles requests on.
    "src/postgres/contexts.rs": "4c5da68a750fb4414016a387ff74b1e6f1b6ac6a6b56d5c54cae05f64e597a41",
    // Reads and settles the reservation an append to a listing or to an item's categories must respect.
    "src/postgres/predicate.rs": "1b045e7d28a82d2698dfa7d4b31037ceee9ff7ea0d63e5536cb25eb3d2918751",
    // Reads the platform policy document a job's dials come from.
    "src/postgres/policy.rs": "b52a759f11d044dc0c9be5e4befbf8ec8dc4e9115d62de58d367a6250df88196",
    // The statements a page's transaction keeps prepared.
    "src/postgres/statements.rs": "6825a81b4eae41242e043c9c15aba9a18e1415f37bda5b208936e75e957efe7c",
    "src/postgres/handler.rs": "5ccd665ae7729bbfe74e53fb3eb89ad193b9c7ae95a6888abd58c1f2af832e02",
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
  manifest: "cdd6e9568a4e9b110c101aac1373b69501ccf67c5cd409cb975588b4a9009384",
  consumers: {
    // Compiles the registry into the host's library; only the pinned binaries reach it.
    "src/lib.rs": "f0c7328b53ee2c171d388ecb3bf5de8b7a8272663f419a26b43eec933b00f56b",
    "src/bin/discovery-projections.rs": "eb3faf4969223f8deda386d8a7d55ba1a52a04d8ade691f9da8b9db1dde2136c",
    "src/projections/config.rs": "1596cd10052948a1e60f4ddf6d36591eab8dafa58c0c681762c326fa91453fbc",
    // Which groups and checkpoints the idle check reads in each context.
    "src/projections/idle.rs": "9bdcccb9cf34b4a9598cf40356795f0b2b3297eecfeba2e9ecc93aa51883271c",
    // The socket through which the worker hands the host its groups' schedule.
    "src/projections/schedule.rs": "34d98e86ac5fce70576296614e27dfe03d4f30535a93b03ff77c7432eba11688",
    "src/projections/schedule_tests.rs": "dd6ec79c64f7f34be31d1a1d58e58bf7c6e754a10c3171b0e3cac7daf766596a",
    // What a host with a schedule puts before each pass: the admission, and databases that answer.
    "src/projections/guard.rs": "eb82b67b96938bfcbe6efb995a0920872eddfb3001aa9b1bf0cd21767f3275a5",
    "src/projections/guard_tests.rs": "409b3a5b6d322f8ade4532d915aa59cf463342a42685b9eccf3bcaa913c66800",
    "src/projections/reach.rs": "4462ee410613eeffd1bbc50e56bda957d56a40a3a00cef8acd33777aac44eefb",
    "src/projections/reach_tests.rs": "e56dbedd6e4296b1e3594711f6f51c8d30523c0d1245bd6150a34c648ebc5254",
    // The registry of groups served through the shared runner's endpoints.
    "src/projections/shared.rs": "fdbd93459becb81e23dd1e980537ded8d3aa24971aa4c1bc77aecb07bc35ad5a",
    // The registry of scheduled jobs served through the shared runner's job pass.
    "src/projections/jobs.rs": "bff1b4c17ba1bc8e33e8ecc4c384cba9c01c6c8ebc627bb75e34a1b67cbc47af",
    // Every retention sweep, run by the one job that crosses contexts.
    "src/projections/retention.rs": "0142e7d162a29898b7229f1eb12f627e72efe4d3699dba4a0d61709988be97ae",
    // Runs the retention job against the parity test's databases.
    "examples/retention_sweeps_runner_parity.rs": "1faa5144736ab1c82e08c8cab636f9f1e1d719c355402791440f671f931e5f6d",
    // Every context's ended durable jobs, deleted by the one job that crosses contexts.
    "src/projections/durable_jobs.rs": "c7531bcb71dc25c1beb18c17baf947d252f2f116dcd7d0f6b3be0831f15df94a",
    // Each context's notification dispatcher, sent through the dispatch crate's pinned statements.
    "src/projections/dispatchers.rs": "cde01ea9dc2d0e6f530c44e720043d954c5be0a8e588502416c5111354a731fc",
    // Joins Inventory's import lane with Marketplace's side of it, through their crates' pinned statements.
    "src/projections/import_batches.rs": "94c5d1960843899dc12b2fec249759730dabb3e5e57c0c36f1dd7e1be944a883",
    // Runs the durable job retention against the parity test's databases.
    "examples/durable_job_retention_runner_parity.rs":
      "e5a0f53747b279053ea7abe4b25b540d91cca744bbb3342c9ba867d452e46fc8",
    // Clears what the wake scheduler leaves behind in the control plane.
    "src/projections/work_signals.rs": "69c370f1c129532e20eb13140f6117a9163ba308bbc93df121411678d5d3bf91",
    // Runs the work signal cleanup against the parity test's databases.
    "examples/work_signal_cleanup_runner_parity.rs": "27ac405cf996c7fef9dadfa472536fe0ff90bafbd069bfde47679bc00e692a8e",
    // Deletes what each context's realtime outbox no longer keeps.
    "src/projections/realtime_outbox.rs": "a2834b88a2819aaa7d0a085bccee1d0dd419d986cb6b233da28d3cb0c59d42cc",
    // Runs that cleanup against the parity test's databases.
    "examples/realtime_outbox_cleanup_runner_parity.rs":
      "2bcbb74d7bd9e04eed66fecfcdba952861b1a36ec5f810fc5510708ac6515bcc",
    "src/projections/tests.rs": "67613bf7835a67e3206afca48838f65f34df6daa20dc6057c36cbc11d7def1e3",
    // Rebuilds registered groups from a deployed environment's read-only sources into a disposable target.
    "src/bin/native-group-census.rs": "cdc7755820acf9ab3a948da6f6903e102dc90c96623c8e206f5a8ad8933776b3",
  },
};
const searchWriter = {
  dir: "bounded-contexts/discovery/features/search/read-model/search-projection-runner",
  manifest: "8d36ce1acaef3b9af8998fcc44352346966df27c613e32f5e09e07bfbfa5c436",
  statements: {
    "../search-projection-backend/Cargo.toml": "d42160738c6e7af46f1336dfe9bd18719c0dfd250b1e2ca177f5921c80649cc5",
    "../search-projection-backend/src/aliases.rs": "f657a29aaf698c662967cfbe3fe22b8e15eee7b5d93c95683612d7ea6eb79181",
    "../search-projection-backend/src/apply.rs": "4da9c5efaacd01aa5ac82c2a74e95e9c438797be25e69c294acdaee6a4df12b1",
    "../search-projection-backend/src/apply/cascade.rs":
      "41b6a58415d50f6dbefa0f4940b7f3a7e0f1e54df368541e1de542d3ebbdfbaf",
    "../search-projection-backend/src/apply/mirrors.rs":
      "daad2cf0047e9c40bc4cafba7103d3575f776afeda16a5a6ea6d5b477c01ee4d",
    "../search-projection-backend/src/apply/rebuild.rs":
      "de812361beff7b6b68ca5b0cc112712aea32c65c1a379f62cf3307059cf3b18f",
    "../search-projection-backend/src/apply/refresh.rs":
      "1ebd1fe400789bf266a1635cecbe01e3595494e5009d81eeca3e089b59082923",
    "../search-projection-backend/src/apply/slice.rs":
      "043723c2b01f0b5b750b1ca9c336a8e8f20bcbaea5ba6c6c17161c4f9dd2cefd",
    "../search-projection-backend/src/apply/sql.rs": "500db8a5f85aa4ae3b70a92b501fd355608181e95be75722a4f28b7bea4f41f3",
    "../search-projection-backend/src/contents.rs": "2f1595e75d04409cbcce9131acf156e112e2ede3cde873936aae18c77b89de0f",
    "../search-projection-backend/src/document.rs": "52171f078f25689c1d30f9222c3a0c4be5daacf0063cc657cf67fe0173fa8a44",
    "../search-projection-backend/src/embedding.rs": "fb2010fdbe3ea0670c1c9a7e33e75ceda522e783dae84c4f237d0e6ddb1e9837",
    "../search-projection-backend/src/envelope.rs": "6772c012e5785cb66d430de485c1d0d3d465fe8aa5f577d1e976c7849d8491df",
    "../search-projection-backend/src/fields.rs": "b8e94eab588e2dee1047ab6137b93ac05f64d7fc3a70fa275aff188b2936d8f9",
    "../search-projection-backend/src/items.rs": "8770e1a159863979f988095f8851bd952f116095eaf5fdf27b7ba20c921c4e89",
    "../search-projection-backend/src/lib.rs": "6c814f7d7232a751b1d35e03db6e1ba10172015191eb59fd7b93d6a5672c5744",
    "../search-projection-backend/src/localized.rs": "ead30b96aa46d6f6fd5838df525a579133a857ceec2ee06d1ef46f3950dfaf42",
    "../search-projection-backend/src/references.rs":
      "61cff80423f6e6096ce21e7e9c09d1f9d9f9be9dadcc30a79f2d23957793ee84",
    "../search-projection-backend/src/run.rs": "1b5169692a8ef4a1ce2fe4846a44c39c7eac3ed294eac563aae2e5560f9d6f1e",
    "../search-projection-backend/src/search_text.rs":
      "26acfa3e9ae1a6c858f6e6846aca60f527eb44f087def6213c7f6b2b90e6cb2b",
    "../search-projection-backend/src/structures.rs":
      "32a650d6aa66fbbb840d08acec207ffcb82911e1b3e56c0a403c4c83f5a4aab1",
    "../../../../support/runtime-support/slug-backend/Cargo.toml":
      "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../../../support/runtime-support/slug-backend/src/lib.rs":
      "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
  },
  consumers: {
    "examples/search_projection_runner_parity.rs": "a155fb3add8c8fc21680d5c8da81000c9b8b7aa9c9b7af90bd023e7fab9c8345",
    "src/envelope.rs": "e1c576012217592f6b1d4b5b6fda0d3c20ac311e3a3a1df5b3b62ab4e9dd179e",
    "src/lib.rs": "85894b104d1bf4da5b4dcea35c935c8b884307360b969d80df5e733d96988be8",
    "src/postgres.rs": "6698fd77804c74d593e96d57c58261f5dce0452cc41df95938d129aa6aaee658",
    "src/postgres/statements.rs": "f23a27e4f7b0dd9fae1a8075063677f5cd4e6279b2f6831c05473e2cffd43da1",
  },
};
const allocationWriter = {
  dir: "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner",
  manifest: "3bcd7536afdeaffd5a41d1fb485b78e1f527815a1015e622e25935b28579a94a",
  statements: {
    "../channel-allocation-projection/Cargo.toml": "130b7e26a9ac5032941f732c234f79667bad29f5d1340755ab20e3b08e170f2a",
    "../channel-allocation-projection/src/lib.rs": "bca306ba8c4f3373f93db6f64dbfcb6136170e9a65e91538541b0a74ef3d7c72",
  },
  consumers: {
    "examples/channel_allocation_runner_parity.rs": "2f7d76f29551000c2db1bd324a2c7ddea5fc6b589b5626d13f8b4df61c7dcb1d",
    "src/lib.rs": "c6ff10b05779c33e558d06620f535f6afa342dff4399056c47c40533178705a1",
    "src/postgres.rs": "82f508ddd05ec9de98198e3a7623fc31ac2b7e3b15ab0c14e620dfbec89907e3",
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
    "src/envelope.rs": "4a71124ee82744dbb3f7727725d79dea7e304d8cee4cb5bab7bc4ec2da553dfd",
    "src/lib.rs": "af447c661c0bb5f7173dd2f37edf5c1f486ce5f06526e3c4c4428784616b32ab",
    "src/postgres.rs": "ee3a08f0e622340da26099ac0fc2c34d726f3f26213bcb6234612c640e2f251e",
    "src/postgres/statements.rs": "67905bf95df65768f357269dbe45f0d35b43ec1a739bf3b7dbcd30e9f60b8d6c",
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
    "examples/offer_standing_runner_parity.rs": "1745b694d0c8d627b9ac715937e58ca95617e39a9edcd2d81ea0ed78fd4316c8",
    "src/lib.rs": "33f96415b42d69c28db786bca24c0045555936160393c8d8ec5279f1a576c4da",
    "src/postgres.rs": "c3fcf48d156efc364aa24c4394124ac5d47bb2ab855c26c46e512a78321fc3b2",
    "src/tests.rs": "4eb8c27e0efaa5478eaf0a979fd3b729b51f2f8d96024183767c4b053b4c0f03",
  },
};
// The item-detail runner holds its statements and reads the shared Fact; it
// reuses the search backend's localized text and the shared slug derivation.
const itemDetailWriter = {
  dir: "bounded-contexts/discovery/features/item-detail/read-model/item-detail-runner",
  manifest: "c8af5f4b17ee01737ce58f7fc9eabf79c13bd50ad8023d3ae928d1e6d4f0c22d",
  statements: {
    "src/sql.rs": "c20b51ada07c3150bf7a0aa1ce359550c58eacd91405c94ea9fe5594caa61202",
    "../../../search/read-model/search-projection-backend/Cargo.toml":
      "d42160738c6e7af46f1336dfe9bd18719c0dfd250b1e2ca177f5921c80649cc5",
    "../../../search/read-model/search-projection-backend/src/lib.rs":
      "6c814f7d7232a751b1d35e03db6e1ba10172015191eb59fd7b93d6a5672c5744",
    "../../../search/read-model/search-projection-backend/src/localized.rs":
      "ead30b96aa46d6f6fd5838df525a579133a857ceec2ee06d1ef46f3950dfaf42",
    "../../../search/read-model/search-projection-backend/src/envelope.rs":
      "6772c012e5785cb66d430de485c1d0d3d465fe8aa5f577d1e976c7849d8491df",
    "../../../search/read-model/search-projection-backend/src/run.rs":
      "1b5169692a8ef4a1ce2fe4846a44c39c7eac3ed294eac563aae2e5560f9d6f1e",
    "../../../../support/runtime-support/slug-backend/Cargo.toml":
      "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../../../support/runtime-support/slug-backend/src/lib.rs":
      "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
  },
  consumers: {
    "examples/item_detail_runner_parity.rs": "829ef7a49874f6e6d342cb1e50c9dd46fb4ffb3151abbdd5f814263b525ba770",
    "src/lib.rs": "695ca6dcc5cac8e5a3d144a2be4571288d4a078ff0fe1a75a0d7eeb4e024d5c5",
    "src/page.rs": "66e0aa65a38de7841a9929a597dde7c9e1059a51c0921b4d0ba0b1cb3abaef56",
    "src/plan.rs": "18fbf0bddc8a4b94b3193f70104c48c93eb3060f74f823920ecfa080ca38c3da",
    "src/postgres.rs": "60e453afc55f8c3ce8d476901204cc34dcdcf5b31565a10779f00356712f9225",
    "src/tests.rs": "0597d3005f30fc9e615bc5f8dfdf7514c047b0a0ff7a0957231c0a6147144a49",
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
      "602ca28a3a78412662faad10d9be4c5dfe3cec2f316c2b2ac5ef222f3a63b1a0",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/measures.rs":
      "cd75d943cd837d0884ddc6c74d97999349cc0420727076375ede2683cd35d49b",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/js.rs":
      "c2f327be3dbd54b46e22561d29311c2c498412da342a04f6534bd24d70f8b3ce",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/schema.rs":
      "f9f07f3ce21611a6b1681ec317af040d6aa178dff7f3b0d93baec243017f4e19",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/sql.rs":
      "71471712b029d5036675ef55e074f5a4b8a3c4449f3f88b1edf167036bec5486",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/text.rs":
      "48aa107a47fbaa8189915ecbfdc5d4b9123213303b905d9c43cc704c2d05c4a4",
  },
  consumers: {
    "examples/catalog_item_runner_parity.rs": "fe1cfc2a568b11442a57da8534dc3a17c76fe0dac12edd840cb840e1b196c5ce",
    "src/lib.rs": "ddcfb358c0a48e14b1a9db20be6e9eaaa6917ecfcfcb948368a19534001e45f8",
    "src/postgres.rs": "fdb18af9651fad36feca9dfbe4826d165ee6238d13aee8a3249b8352a1f7bd30",
    "src/tests.rs": "85af1bc679593d074f975858bfc91a96a75d415826fbc1371d0ca9c602854700",
  },
};
// The Collections catalog mirror runner holds Collections' Catalog mirror writes, reads the mirror back to rebuild
// product schemas and truncates the mirror on reset. Its statements and plan come from the pure shared catalog
// mirror crate, pinned here.
const collectionsCatalogWriter = {
  dir: "bounded-contexts/collections/features/saved-lists/integrations/catalog/catalog-product-runner",
  manifest: "bb0d2e0b9ce3fd8e0d9feaadb8bcadc059e05bdb734a394c36ff24f289feaae8",
  statements: {
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/Cargo.toml":
      "81ca15c30d210a7cdd0acc1b11d081696040b7bad1011f26d6988a3b9901818c",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/lib.rs":
      "602ca28a3a78412662faad10d9be4c5dfe3cec2f316c2b2ac5ef222f3a63b1a0",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/js.rs":
      "c2f327be3dbd54b46e22561d29311c2c498412da342a04f6534bd24d70f8b3ce",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/measures.rs":
      "cd75d943cd837d0884ddc6c74d97999349cc0420727076375ede2683cd35d49b",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/schema.rs":
      "f9f07f3ce21611a6b1681ec317af040d6aa178dff7f3b0d93baec243017f4e19",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/sql.rs":
      "71471712b029d5036675ef55e074f5a4b8a3c4449f3f88b1edf167036bec5486",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/text.rs":
      "48aa107a47fbaa8189915ecbfdc5d4b9123213303b905d9c43cc704c2d05c4a4",
  },
  consumers: {
    "examples/catalog_product_runner_parity.rs": "23a9d8c0296c4efaf95e0e8aeb26f6f8f4b01c5c0892e34cc691773f1d26065c",
    "src/lib.rs": "5f8d137c86855d3df3eb0359610b0dfd358672a8a94224fcc28916d64d5d6bb5",
    "src/postgres.rs": "150a32882d503913821de56c88853f53f396709cb21654379f5227b85c2ac9b7",
    "src/tests.rs": "5eba5b02d4896986d39edba95016c745f65e40cbd470c1f95aa0314f02271535",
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
      "602ca28a3a78412662faad10d9be4c5dfe3cec2f316c2b2ac5ef222f3a63b1a0",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/js.rs":
      "c2f327be3dbd54b46e22561d29311c2c498412da342a04f6534bd24d70f8b3ce",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/measures.rs":
      "cd75d943cd837d0884ddc6c74d97999349cc0420727076375ede2683cd35d49b",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/schema.rs":
      "f9f07f3ce21611a6b1681ec317af040d6aa178dff7f3b0d93baec243017f4e19",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/sql.rs":
      "71471712b029d5036675ef55e074f5a4b8a3c4449f3f88b1edf167036bec5486",
    "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror/src/text.rs":
      "48aa107a47fbaa8189915ecbfdc5d4b9123213303b905d9c43cc704c2d05c4a4",
  },
  consumers: {
    "examples/catalog_item_runner_parity.rs": "9535d7743b75d8f40604a2a5279818f199ed59a91adc74f2c148a288dd14f8e0",
    "src/lib.rs": "086a5c5854d7c1f4956e37e759a311490cffc838db01e6847db5e48d55360d98",
    "src/postgres.rs": "222874e1f4e5240f9b2fceb57ef8603527682c8bb7c8799c0e7341d4b5b437a3",
    "src/sql.rs": "9c9fe5e055608cc05785483f645f2eeabd2a47b28cf75dc0e16e63fd9172e26e",
    "src/tests.rs": "41978a31486a73294cfbf8a408798510592a6c09cfac946826fa1dad04f896cb",
  },
};
// Binds the Discovery market group's six subscriptions to the shared group
// runner; its listings refresh feed rows through the bound feed row writer.
const marketWriter = {
  dir: "bounded-contexts/discovery/support/market-support/market-projection-runner",
  manifest: "c4da37189e442becde8191daba7018354bf7f343139ccc122333e416be736285",
  statements: {
    "src/postgres/marketplace/sql.rs": "6a2787616c9e45321c78422741397b214ca32882396e135014777964e54faa3b",
    "../../runtime-support/slug-backend/Cargo.toml": "acde3879ec2ec03b201d4c3503e8104b671d829e1bb23eb24ae7f6c818cefd78",
    "../../runtime-support/slug-backend/src/lib.rs": "37f6b757c1cc962751f0ea54cfa59984f3a8ab70536da29ef6e37072aaf7cf19",
    // Shared with Checkout's seller accounts runner and Marketplace's review runner: before
    // repinning a change here, rerun all three runners' parity tests.
    "../../../../../infrastructure/event-core-postgres/native-review-scoring/Cargo.toml":
      "aa14d981eb33be396c55ee92dc07329be8389eb1db50ba1a729a36c5e9aa3218",
    "../../../../../infrastructure/event-core-postgres/native-review-scoring/src/lib.rs":
      "aaa767dcf9af1692733681e8f586c05b7a03387a38980f9afda2797d5c6cd6e1",
  },
  consumers: {
    "examples/market_projection_runner_parity.rs": "b5f7862e4a8461c0e073afeae0662c8613dcdc1b779968ea14ef3f7366927536",
    "src/lib.rs": "97422960455fc9e1069ae86dacda8bb37319c8cb25ef62215ea779194962d04a",
    "src/decode.rs": "3c8eb0bc2547b56f4f59fabc599597a4bcee359f8dba1a4ac3d130cafd6a9287",
    "src/listing_json.rs": "0c7ebcc8cdd585ed8593326e4267d27584b8fa6e2ed18400552070b26ddd1a1b",
    "src/tests.rs": "2af438668194bdb133961e68d4ee797bf16a8537ee4f947a6ce54b50d7bbc538",
    "src/postgres.rs": "2f93c9307d577f266971ff7972057e2dddab0488e67665ff7b61d1b96607e88c",
    "src/postgres/bind.rs": "9af356d306141f98bc903fd0e6bec7825d74901d3dc20380f9b632329cf52d0e",
    "src/postgres/catalog.rs": "aae140bbd91ce2e8704e4bf2cfb17811728f1f5e9c221ca6377db22711579902",
    "src/postgres/checkout.rs": "adbcef116d9ea02de3679c0ff3ae80e76ed79318134855ed6c56d8b0196f25b2",
    "src/postgres/identity.rs": "fef303a32e36bebff56cf131b3795bc0e847264862b64b126cf78cc4f1b63c73",
    "src/postgres/inventory.rs": "de733170bb9fa4700df7665953382ed306b308941983199a06d7f8037ff0e7b3",
    "src/postgres/market.rs": "a900c6dc0ece8f3c475771d7ba82c9034a9c3510fdb8f24410f981f4a893ddcc",
    "src/postgres/marketplace.rs": "e00f4fec5bd458b9c8674d6a78519a5cda39d64de4252bb16738a21b068e8433",
    "src/postgres/ordering.rs": "70b2102985f7a3238b9b9f368d55fb0fb8e27a5aeab0dbcb2fe3cecf7514dc70",
  },
};
// Native projection runners bound only to the shared projection runner, and the
// crates of the native platform API, one JSON file per crate in
// managed-postgres-writers/ named for the crate, so each registration merges
// independently. Each file holds the crate's directory, its manifest digest and
// its consumer digests; a crate binds only when its manifest names the crate its
// file does. A crate that is no runner lists in `through` every pinned crate its
// manifest depends on, and binds only when each of them has.
const registeredWriterDir = new URL("./managed-postgres-writers/", import.meta.url);
const digestPattern = /^[0-9a-f]{64}$/u;
const crateNamePattern = /^chase-sets(?:-[a-z0-9]+)+$/u;
const writerPathPattern = /^(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+$/u;
function namesCratesInOrder(names) {
  return (
    Array.isArray(names) &&
    names.length > 0 &&
    names.every(
      (name, i) => typeof name === "string" && crateNamePattern.test(name) && (i === 0 || names[i - 1] < name),
    )
  );
}
export function parseRegisteredWriter(fileName, text) {
  const crate = fileName.endsWith(".json") ? fileName.slice(0, -".json".length) : "";
  const entry = JSON.parse(text);
  const keys = entry && typeof entry === "object" && !Array.isArray(entry) ? Object.keys(entry).sort() : [];
  const valid =
    crateNamePattern.test(crate) &&
    ["consumers", "dir", "manifest"].every((key) => keys.includes(key)) &&
    keys.every((key) => ["consumers", "dir", "holds", "manifest", "through"].includes(key)) &&
    (entry.holds === undefined || (typeof entry.holds === "string" && entry.holds.length > 0)) &&
    (entry.through === undefined || namesCratesInOrder(entry.through)) &&
    typeof entry.dir === "string" &&
    writerPathPattern.test(entry.dir) &&
    !entry.dir.split("/").some((part) => part === "." || part === "..") &&
    digestPattern.test(entry.manifest) &&
    entry.consumers &&
    typeof entry.consumers === "object" &&
    !Array.isArray(entry.consumers) &&
    (entry.through ? ["src/lib.rs"] : ["src/lib.rs", "src/postgres.rs"]).every((target) => target in entry.consumers) &&
    Object.entries(entry.consumers).every(
      ([target, digest]) =>
        /^(?:src|examples|tests)\/(?:[a-z0-9_]+\/)*[a-z0-9_]+\.rs$/u.test(target) &&
        typeof digest === "string" &&
        digestPattern.test(digest),
    );
  if (!valid) throw new Error("invalid managed Postgres writer registration: " + fileName);
  return {
    crate,
    dir: entry.dir,
    manifest: entry.manifest,
    statements: {},
    consumers: { ...entry.consumers },
    through: entry.through ?? ["chase-sets-projection-runner"],
  };
}
const registeredWriters = readdirSync(registeredWriterDir)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => parseRegisteredWriter(name, readFileSync(new URL(name, registeredWriterDir), "utf8")));

// Every native crate that opens or wraps a PostgreSQL session, by its Cargo
// name, one per line in lexical order so additions merge independently. Its
// Rust path is the same name with underscores.
const postgresCrates = [
  "chase-sets-checkout-catalog-item-runner",
  "chase-sets-collections-catalog-product-runner",
  "chase-sets-discovery-category-runner",
  "chase-sets-discovery-feed-row-runner",
  "chase-sets-discovery-item-detail-runner",
  "chase-sets-discovery-market-projection-runner",
  "chase-sets-discovery-offer-standing-runner",
  "chase-sets-discovery-saved-list-picker-runner",
  "chase-sets-discovery-search-runner",
  "chase-sets-inventory-channel-allocation-runner",
  "chase-sets-marketplace-catalog-item-runner",
];
for (const [i, name] of postgresCrates.entries())
  if (!/^chase-sets(?:-[a-z0-9]+)+$/u.test(name) || (i > 0 && postgresCrates[i - 1] >= name))
    throw new Error("postgresCrates must be unique crate names in lexical order: " + name);
for (const { crate } of registeredWriters)
  if (postgresCrates.includes(crate)) throw new Error("a registered writer is also listed in postgresCrates: " + crate);
const driverCrates = [...postgresCrates, ...registeredWriters.map(({ crate }) => crate)];
const rustDriver = new RegExp(
  String.raw`\b(?:tokio_postgres(?:_rustls)?|chase_sets_managed_postgres|chase_sets_projection_runner|chase_sets_platform_worker|` +
    driverCrates.map((name) => name.replaceAll("-", "_")).join("|") +
    String.raw`|sqlx|diesel|NoTls|postgres_(?:native_tls|openssl))\b|\bpostgres\s*::\s*(?:Client|Config|NoTls|connect)\b|\bNative(?:Suggestion|ItemPage|Similar)Reader\s*::\s*open\b`,
  "u",
);
const cargoDriver = new RegExp(
  String.raw`(?<![\w-])(?:tokio-postgres|chase-sets-managed-postgres|chase-sets-projection-runner|` +
    driverCrates.join("|") +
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
    const allocationBound = boundWriter(allocationWriter, [
      /^chase-sets-projection-runner = \{ path = "([^"]+)"/mu,
      projectionRunner.dir,
    ]);
    if (allocationBound) writers.push(allocationWriter);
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
      boundWriter(
        collectionsCatalogWriter,
        [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir],
        [
          /^chase-sets-catalog-mirror = \{ path = "([^"]+)"/mu,
          "infrastructure/event-core-postgres/native-catalog-mirror",
        ],
      )
    )
      writers.push(collectionsCatalogWriter);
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
    if (boundWriter(standingWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(standingWriter);
    if (boundWriter(itemDetailWriter, [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir]))
      writers.push(itemDetailWriter);
    const boundDirs = new Map([
      ["chase-sets-managed-postgres", owner.dir],
      ["chase-sets-projection-runner", projectionRunner.dir],
    ]);
    const pathTo = (crate) => new RegExp(String.raw`^${crate} = \{ path = "([^"]+)"`, "mu");
    let waiting = registeredWriters;
    let ready;
    // A crate that binds may be the last one another was waiting for.
    do {
      ready = waiting.filter(
        (writer) =>
          writer.through.every((crate) => boundDirs.has(crate)) &&
          boundWriter(writer, ...writer.through.map((crate) => [pathTo(crate), boundDirs.get(crate)])) &&
          new RegExp(String.raw`^name = "${writer.crate}"$`, "mu").test(files.get(writer.dir + "/Cargo.toml").text),
      );
      for (const writer of ready) boundDirs.set(writer.crate, writer.dir);
      writers.push(...ready);
      waiting = waiting.filter((writer) => !ready.includes(writer));
    } while (ready.length > 0);
    // The registered writers the host serves through its shared group registry:
    // each must be bound itself and resolve exactly to its registered directory.
    const hostManifestText = files.get(categoryHost.dir + "/Cargo.toml")?.text ?? "";
    const hostRegistered = registeredWriters
      .filter(({ crate }) => new RegExp(String.raw`^${crate} = `, "mu").test(hostManifestText))
      .map((writer) => ({
        bound: writers.includes(writer),
        dependency: [new RegExp(String.raw`^${writer.crate} = \{ path = "([^"]+)"`, "mu"), writer.dir],
      }));
    // The host runs every writer, so it binds only when each resolves exactly to its bound writer.
    if (
      searchBound &&
      pickerBound &&
      allocationBound &&
      hostRegistered.every(({ bound }) => bound) &&
      boundWriter(
        categoryHost,
        [/^chase-sets-discovery-category-runner = \{ path = "([^"]+)"/mu, categoryWriter.dir],
        [/^chase-sets-discovery-search-runner = \{ path = "([^"]+)"/mu, searchWriter.dir],
        [/^chase-sets-discovery-saved-list-picker-runner = \{ path = "([^"]+)"/mu, pickerWriter.dir],
        [/^chase-sets-inventory-channel-allocation-runner = \{ path = "([^"]+)"/mu, allocationWriter.dir],
        [/^chase-sets-projection-runner = \{ path = "([^"]+)"/mu, projectionRunner.dir],
        ...hostRegistered.map(({ dependency }) => dependency),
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
  return classifyTrackedFiles({
    entries: listTrackedEntries(repoRoot),
    readBytes: (filePath) => readFileSync(path.join(repoRoot, filePath)),
    isIgnored: (filePath) => isGitIgnored(repoRoot, filePath),
    head: head ?? readHead(repoRoot),
  });
}

// Everything after the tracked files are known. It reads no Git state or disk of its own, so the command's
// verdict comes from the same code a test can run on files it holds in memory.
export function classifyTrackedFiles({ entries, readBytes, isIgnored, head }) {
  const tracked = new Set(entries.map((entry) => entry.path));
  const files = new Map();
  for (const entry of entries) files.set(entry.path, readEntry(readBytes, entry));
  const context = { ...buildResolutionContext(files, tracked), isIgnored, ignored: new Map() };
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
      head,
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

export function listTrackedEntries(repoRoot) {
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

function readEntry(readBytes, entry) {
  const file = { ...newNode(entry.path), readable: false, text: "", grammar: "unreadable", subNodes: new Map() };
  if (entry.mode === "160000" || entry.mode === "120000") return { ...file, readable: true, grammar: "data" };
  let bytes;
  try {
    bytes = readBytes(entry.path);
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

// A container command that enters one directory and replaces its shell with that directory's built program.
// No other node flag is accepted: --require or --import could load a client from outside the package.
const PACKAGE_NODE_LAUNCH =
  /^(?:sh -lc )?cd ([\w-]+(?:\/[\w-]+)*) && exec node (?:--enable-source-maps )?dist\/[\w-]+(?:\/[\w-]+)*\.js$/u;

// Only a tracked package's own directory is entered; any other command is read from the caller's directory.
function launchDirectory(text, context, cwd) {
  const entered = PACKAGE_NODE_LAUNCH.exec(text)?.[1];
  const directory = entered && joinPath(cwd, entered);
  return directory && context.manifests.has(directory) ? directory : cwd;
}

function analyzeShell(node, text, context, callerDirectory) {
  const cwd = launchDirectory(text, context, callerDirectory);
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
  if (!context.ignored.has(candidate)) context.ignored.set(candidate, context.isIgnored(candidate));
  return context.ignored.get(candidate);
}

function isGitIgnored(repoRoot, candidate) {
  const result = spawnSync("git", ["check-ignore", "-q", "--no-index", "--", candidate], {
    cwd: repoRoot,
    windowsHide: true,
  });
  return result.status === 0;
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
  // This rule judges Rust by what it says. The hashes above judge it by whether it changed. Both must pass.
  const rust = scanRustPostgresClients({
    entries: listTrackedEntries(process.cwd()),
    readBytes: (filePath) => readFileSync(filePath),
  });
  console.log(`rust client rule: read ${rust.read} files; violations ${rust.violations.length}`);
  for (const violation of rust.violations) {
    console.error(`rust-client-rule: ${violation.path}:${violation.line}: ${violation.message}`);
  }
  const failures = managedPostgresClientPolicyFailures(report);
  if (rust.violations.length > 0) failures.push("rust-client-rule");
  if (failures.length > 0) {
    console.error(`managed-postgres-client-policy failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  acquireHeavySlot("script-battery");
  main();
}
