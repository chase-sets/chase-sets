export const ADMIN_TOPOLOGY_MODES = ["staging", "public-marketplace", "production-platform-disabled"];
export const ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID = "SMOKE-API-MARKETPLACE-POSTAGE-POLICIES";

export const ADMIN_SHELL_SECTIONS = ["Access", "Catalog", "Commerce", "Growth", "Support", "Platform"];

export const ADMIN_PARTIAL_ACTORS = [
  {
    id: "AS-ACTOR-SECURITY-MANAGE",
    permission: "security.manage",
    expectedSections: ["Access"],
    expectedEntryPaths: ["/access"],
  },
  {
    id: "AS-ACTOR-PROJECTION-OPERATIONS-VIEW",
    permission: "projection-operations.view",
    expectedSections: ["Platform"],
    expectedEntryPaths: ["/platform", "/platform/projections"],
  },
  {
    id: "AS-ACTOR-MEMBERSHIPS-VIEW",
    permission: "memberships.view",
    expectedSections: ["Access"],
    expectedEntryPaths: ["/access", "/access/memberships"],
  },
  {
    id: "AS-ACTOR-PUBLIC-PRESENCE-VIEW",
    permission: "public-presence.view",
    expectedSections: ["Growth"],
    expectedEntryPaths: ["/growth", "/growth/waitlist"],
  },
  {
    id: "AS-ACTOR-POSTAGE-POLICIES-VIEW",
    permission: "postage-policies.view",
    expectedSections: ["Commerce"],
    expectedEntryPaths: ["/commerce", "/commerce/postage-policies"],
  },
  {
    id: "AS-ACTOR-PLATFORM-FEEDBACK-VIEW",
    permission: "platform-feedback.view",
    expectedSections: ["Support"],
    expectedEntryPaths: ["/support", "/support/platform-feedback"],
  },
];

export const ADMIN_PARTIAL_ACTOR_EVIDENCE_ROWS = ADMIN_PARTIAL_ACTORS.map((actor) => ({
  id: `EVIDENCE-${actor.id}`,
  actorId: actor.id,
  permission: actor.permission,
  expectedEntryPaths: actor.expectedEntryPaths,
  expectedSections: actor.expectedSections,
  evidenceFiles: ["deployables/corten-pilot/admin/src/tests.rs"],
  command: "cargo test --manifest-path deployables/corten-pilot/Cargo.toml -p corten-pilot-admin section",
}));

export const ADMIN_WEB_API_DEPENDENCIES = [
  {
    id: "API-AUTH-ACCESS-SESSIONS",
    section: "Access",
    surface: "Access Session Administration",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/access/sessions.rs",
    apiPath: "/api/auth",
    sourceEvidence: ['"/api/auth/sessions/{}"', '"/api/auth/sessions?{}"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/auth",
    smokeCoverageId: "SMOKE-API-AUTH-ACCESS-SESSIONS",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "platform-api landing route or internal-origin",
      "production-platform-disabled": "platform-api landing route or internal-origin",
    },
  },
  {
    id: "API-IDENTITY-ACCESS-ADMIN",
    section: "Access",
    surface: "Access Identity Administration",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/access/api.rs",
    apiPath: "/api/identity",
    sourceEvidence: ['"/api/identity{rest}"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/identity",
    smokeCoverageId: "SMOKE-API-IDENTITY-ACCESS-ADMIN",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "platform-api landing route or internal-origin",
      "production-platform-disabled": "platform-api landing route or internal-origin",
    },
  },
  {
    id: "API-CATALOG-ADMIN-SERVER",
    section: "Catalog",
    surface: "Catalog Admin Server Loaders",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/catalog/api.rs",
    apiPath: "/api/catalog",
    sourceEvidence: ['"/api/catalog"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/catalog",
    smokeCoverageId: "SMOKE-API-CATALOG-ADMIN-SERVER",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-COMMERCIAL-TERMS-ADMIN-SERVER",
    section: "Commerce",
    surface: "Commercial Terms Admin Server Loaders",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/commerce/terms.rs",
    apiPath: "/api/commercial-terms",
    sourceEvidence: ['"/api/commercial-terms"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/commercial-terms",
    smokeCoverageId: "SMOKE-API-COMMERCIAL-TERMS-ADMIN-SERVER",
    topologyExpectations: {
      staging: "authenticated admin page/loader evidence",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-MARKETPLACE-POSTAGE-POLICIES",
    section: "Commerce",
    surface: "Commerce Postage Policies",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/api.rs",
    apiPath: "/api/marketplace/admin/postage-policies",
    sourceEvidence: ['"/api/marketplace/admin/postage-policies"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/marketplace",
    smokeCoverageId: ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID,
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-MARKETPLACE-GOOGLE-SHOPPING",
    section: "Growth",
    surface: "Growth Google Shopping",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/growth/google_shopping.rs",
    apiPath: "/api/marketplace/google-shopping",
    sourceEvidence: ['"/api/marketplace/google-shopping"', "feed-rows"],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/marketplace",
    smokeCoverageId: "SMOKE-API-MARKETPLACE-GOOGLE-SHOPPING",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-PUBLIC-PRESENCE-ADMIN-SERVER",
    section: "Growth",
    surface: "Public Presence Admin Server Loaders",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/growth/waitlist.rs",
    apiPath: "/api/public-presence",
    sourceEvidence: ['"/api/public-presence/admin/waitlist"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/public-presence",
    smokeCoverageId: "SMOKE-API-PUBLIC-PRESENCE-ADMIN-SERVER",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "platform-api landing route or internal-origin",
    },
  },
  {
    id: "API-MARKETPLACE-SUPPORT-REQUESTS",
    section: "Support",
    surface: "Support Request Operations",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/support/requests.rs",
    apiPath: "/api/marketplace/support-requests/ops",
    sourceEvidence: ['"/api/marketplace/support-requests"', "{BASE}/ops"],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/marketplace",
    smokeCoverageId: "SMOKE-API-MARKETPLACE-SUPPORT-REQUESTS",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-EXPERIENCE-PLATFORM-FEEDBACK",
    section: "Support",
    surface: "Platform Feedback",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/support/feedback.rs",
    apiPath: "/api/experience",
    sourceEvidence: ['"/api/experience/platform-feedback"'],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/experience",
    smokeCoverageId: "SMOKE-API-EXPERIENCE-PLATFORM-FEEDBACK",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "platform-api landing route or internal-origin",
    },
  },
  {
    id: "API-PLATFORM-PROJECTIONS",
    section: "Platform",
    surface: "Platform Projections",
    callerType: "server-loader/action",
    sourceFile: "deployables/corten-pilot/admin/src/projections/api.rs",
    apiPath: "/api/platform/projections",
    sourceEvidence: ["/api/platform/projections"],
    contract: "internal-origin server call",
    localProxyPrefix: "/api/platform",
    smokeCoverageId: "SMOKE-API-PLATFORM-PROJECTIONS",
    topologyExpectations: {
      staging: "internal-origin or authenticated API data",
      "public-marketplace": "internal-origin",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-PUBLIC-PRESENCE-WAITLIST-EXPORT",
    section: "Growth",
    surface: "Public Presence Waitlist Export",
    callerType: "direct-download",
    sourceFile: "deployables/corten-pilot/admin/src/growth/waitlist.rs",
    apiPath: "/api/public-presence/admin/waitlist/export",
    sourceEvidence: ["/api/public-presence/admin/waitlist", "{BASE}/export?"],
    contract: "admin public ingress",
    localProxyPrefix: "/api/public-presence",
    smokeCoverageId: "SMOKE-API-WAITLIST-EXPORT",
    topologyExpectations: {
      staging: "download returns CSV or authorization response",
      "public-marketplace": "admin public ingress",
      "production-platform-disabled": "admin public ingress",
    },
  },
  {
    id: "API-CATALOG-REALTIME-ACCOUNT-EVENTS",
    section: "Catalog",
    surface: "Catalog Realtime Account Events",
    callerType: "event-source",
    sourceFile: "infrastructure/platform-runtime/realtime-web.ts",
    apiPath: "/api/realtime/account/events",
    sourceEvidence: ["/api/realtime/account/events", "EventSource"],
    contract: "admin public ingress",
    localProxyPrefix: "/api/realtime",
    smokeCoverageId: "SMOKE-API-CATALOG-REALTIME",
    topologyExpectations: {
      staging: "SSE opens or returns controlled authorization response",
      "public-marketplace": "admin public ingress",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-CATALOG-SOURCE-OBS-INTEGRATION-JOB-EVENTS",
    section: "Catalog",
    surface: "Catalog Source Observation Integration Job Events",
    callerType: "durable-job-event-source",
    sourceFile: "bounded-contexts/catalog/features/source-observations/api/route-modules/integration-job-routes.ts",
    apiPath: "/api/catalog/source-observations/integration-jobs/:jobId/events",
    sourceEvidence: ["/integration-jobs/:jobId/events"],
    contract: "admin public ingress",
    localProxyPrefix: "/api/catalog",
    smokeCoverageId: "SMOKE-API-CATALOG-INTEGRATION-JOB-STREAM",
    topologyExpectations: {
      staging: "SSE opens or returns controlled authorization/not-found response",
      "public-marketplace": "admin public ingress",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-CATALOG-SOURCE-OBS-BULK-JOB-EVENTS",
    section: "Catalog",
    surface: "Catalog Source Observation Bulk Job Events",
    callerType: "durable-job-event-source",
    sourceFile: "bounded-contexts/catalog/features/source-observations/api/route-modules/bulk-review-job-routes.ts",
    apiPath: "/api/catalog/source-observations/bulk-jobs/:jobId/events",
    sourceEvidence: ["/bulk-jobs/:jobId/events"],
    contract: "admin public ingress",
    localProxyPrefix: "/api/catalog",
    smokeCoverageId: "SMOKE-API-CATALOG-BULK-JOB-STREAM",
    topologyExpectations: {
      staging: "SSE opens or returns controlled authorization/not-found response",
      "public-marketplace": "admin public ingress",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
  {
    id: "API-CATALOG-AUTHORING-BULK-JOB-EVENTS",
    section: "Catalog",
    surface: "Catalog Authoring Bulk Job Events",
    callerType: "durable-job-event-source",
    sourceFile: "deployables/corten-pilot/admin/src/catalog/api.rs",
    apiPath: "/api/catalog/bulk-authoring-jobs/:jobId/events",
    sourceEvidence: ["/bulk-authoring-jobs/", "/events"],
    contract: "admin public ingress",
    localProxyPrefix: "/api/catalog",
    smokeCoverageId: "SMOKE-API-CATALOG-AUTHORING-JOB-STREAM",
    topologyExpectations: {
      staging: "SSE opens or returns controlled authorization/not-found response",
      "public-marketplace": "admin public ingress",
      "production-platform-disabled": "controlled-unavailable or valid internal origin",
    },
  },
];

export const ADMIN_SHELL_SMOKE_MATRIX = [
  ...ADMIN_SHELL_SECTIONS.map((section) => ({
    id: `SMOKE-SHELL-${section.toUpperCase()}`,
    kind: "section-shell",
    section,
    route: `/${section.toLowerCase()}`,
    actor: "all-admin-permissions",
    assertions: [
      "shared top app bar",
      "account/sign-out access",
      "local navigation",
      "no retired SellerBadge Verified chip",
    ],
    evidence: "browser or deployed Playwright smoke",
  })),
  ...ADMIN_PARTIAL_ACTORS.map((actor) => ({
    id: actor.id,
    kind: "partial-actor",
    section: actor.expectedSections.join("+"),
    route: actor.expectedEntryPaths.join(", "),
    actor: actor.permission,
    assertions: ["direct route entry", "section root resolution", "no misleading cross-section links"],
    evidence: "browser smoke or targeted auth/layout release evidence",
  })),
  {
    id: "SMOKE-LINK-PROMO-BAR-PUBLIC-HREF",
    kind: "content-managed-link",
    section: "Growth",
    route: "/growth/promo-bar",
    actor: "public-presence.view",
    assertions: ["public relative hrefs resolve to marketplace origin or render inert when origin is unavailable"],
    evidence: "browser smoke or guarded preview rendering test",
  },
  {
    id: "SMOKE-LINK-CROSS-SECTION-PERMISSION-AWARE",
    kind: "cross-section-link",
    section: "Growth+Platform",
    route: "/growth/google-shopping, /platform/projections",
    actor: "least-privilege section actor",
    assertions: ["same-host cross-section shortcuts render only with target permission"],
    evidence: "browser smoke or guardrail command output",
  },
  ...ADMIN_WEB_API_DEPENDENCIES.map((dependency) => ({
    id: dependency.smokeCoverageId,
    kind: "api-topology",
    section: dependency.section,
    route: dependency.apiPath,
    actor: "authorized admin or unauthenticated topology probe",
    assertions: [dependency.contract, dependency.callerType, dependency.id],
    evidence: "deployed smoke, topology inventory output, or controlled-unavailable release evidence",
  })),
];

export const ADMIN_DEPLOYED_PAGE_SMOKE_ROWS = [
  {
    id: "SMOKE-PAGE-ACCESS-USERS",
    path: "/access/users",
    section: "Access",
    expectedText: ["Access", "Users"],
    coverageIds: ["SMOKE-SHELL-ACCESS", "SMOKE-API-IDENTITY-ACCESS-ADMIN"],
  },
  {
    id: "SMOKE-PAGE-ACCESS-SESSIONS",
    path: "/access/sessions",
    section: "Access",
    expectedText: ["Access", "Sessions"],
    coverageIds: ["SMOKE-SHELL-ACCESS", "SMOKE-API-AUTH-ACCESS-SESSIONS"],
  },
  {
    id: "SMOKE-PAGE-CATALOG-ITEMS",
    path: "/catalog/catalog-items",
    section: "Catalog",
    expectedText: ["Catalog", "Catalog Items"],
    coverageIds: ["SMOKE-SHELL-CATALOG", "SMOKE-API-CATALOG-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PAGE-COMMERCE-TERMS-SCHEDULES",
    path: "/commerce/terms/schedules",
    section: "Commerce",
    expectedText: ["Commerce", "Commercial Terms", "Active and scheduled terms"],
    coverageIds: ["SMOKE-SHELL-COMMERCE", "SMOKE-API-COMMERCIAL-TERMS-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PAGE-COMMERCE-TERMS-AGREEMENTS",
    path: "/commerce/terms/agreements",
    section: "Commerce",
    expectedText: ["Commerce", "Commercial Terms", "Active and scheduled terms"],
    coverageIds: ["SMOKE-SHELL-COMMERCE", "SMOKE-API-COMMERCIAL-TERMS-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PAGE-COMMERCE-POSTAGE-POLICIES",
    path: "/commerce/postage-policies",
    section: "Commerce",
    expectedText: ["Commerce", "Postage Policies"],
    coverageIds: ["SMOKE-SHELL-COMMERCE", ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID],
  },
  {
    id: "SMOKE-PAGE-GROWTH-GOOGLE-SHOPPING",
    path: "/growth/google-shopping",
    section: "Growth",
    expectedText: ["Growth", "Google Shopping"],
    coverageIds: ["SMOKE-SHELL-GROWTH", "SMOKE-API-MARKETPLACE-GOOGLE-SHOPPING"],
  },
  {
    id: "SMOKE-PAGE-GROWTH-WAITLIST",
    path: "/growth/waitlist",
    section: "Growth",
    expectedText: ["Growth", "Waitlist"],
    coverageIds: ["SMOKE-SHELL-GROWTH", "SMOKE-API-PUBLIC-PRESENCE-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PAGE-GROWTH-PROMO-BAR",
    path: "/growth/promo-bar",
    section: "Growth",
    expectedText: ["Growth", "Promo Bar"],
    coverageIds: ["SMOKE-SHELL-GROWTH", "SMOKE-API-PUBLIC-PRESENCE-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PAGE-SUPPORT-REQUESTS",
    path: "/support/requests",
    section: "Support",
    expectedText: ["Support"],
    coverageIds: ["SMOKE-SHELL-SUPPORT", "SMOKE-API-MARKETPLACE-SUPPORT-REQUESTS"],
  },
  {
    id: "SMOKE-PAGE-SUPPORT-PLATFORM-FEEDBACK",
    path: "/support/platform-feedback",
    section: "Support",
    expectedText: ["Support", "Platform Feedback"],
    coverageIds: ["SMOKE-SHELL-SUPPORT", "SMOKE-API-EXPERIENCE-PLATFORM-FEEDBACK"],
  },
  {
    id: "SMOKE-PAGE-PLATFORM-PROJECTIONS",
    path: "/platform/projections",
    section: "Platform",
    expectedText: ["Platform", "Projection Operations"],
    coverageIds: ["SMOKE-SHELL-PLATFORM", "SMOKE-API-PLATFORM-PROJECTIONS"],
  },
];

export const ADMIN_DEPLOYED_API_SMOKE_PROBES = [
  {
    id: "SMOKE-PROBE-AUTH-SESSION",
    path: "/api/auth/session",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-AUTH-ACCESS-SESSIONS"],
  },
  {
    id: "SMOKE-PROBE-IDENTITY-CURRENT-ACTOR",
    path: "/api/identity/current-actor-display",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-IDENTITY-ACCESS-ADMIN"],
  },
  {
    id: "SMOKE-PROBE-CATALOG-PROVIDER-PROFILES",
    path: "/api/catalog/source-observations/provider-profiles",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-CATALOG-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PROBE-COMMERCIAL-TERMS-SCHEDULES",
    path: "/api/commercial-terms/schedules?limit=1&offset=0",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-COMMERCIAL-TERMS-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PROBE-MARKETPLACE-POSTAGE-POLICIES",
    path: "/api/marketplace/admin/postage-policies?limit=1&offset=0",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: [ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID],
  },
  {
    id: "SMOKE-PROBE-MARKETPLACE-GOOGLE-SHOPPING",
    path: "/api/marketplace/google-shopping/feed-rows?limit=1&offset=0",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-MARKETPLACE-GOOGLE-SHOPPING"],
  },
  {
    id: "SMOKE-PROBE-PUBLIC-PRESENCE-WAITLIST",
    path: "/api/public-presence/admin/waitlist?limit=1&offset=0",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-PUBLIC-PRESENCE-ADMIN-SERVER"],
  },
  {
    id: "SMOKE-PROBE-MARKETPLACE-SUPPORT-REQUESTS",
    path: "/api/marketplace/support-requests/ops?limit=1&offset=0",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-MARKETPLACE-SUPPORT-REQUESTS"],
  },
  {
    id: "SMOKE-PROBE-EXPERIENCE-PLATFORM-FEEDBACK",
    path: "/api/experience/platform-feedback?limit=1&offset=0",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-EXPERIENCE-PLATFORM-FEEDBACK"],
  },
  {
    id: "SMOKE-PROBE-PLATFORM-PROJECTIONS",
    path: "/api/platform/projections",
    method: "GET",
    accept: "application/json",
    expectedStatuses: [200, 401, 403, 503],
    expectedContentTypes: ["application/json"],
    coverageIds: ["SMOKE-API-PLATFORM-PROJECTIONS"],
  },
  {
    id: "SMOKE-PROBE-WAITLIST-EXPORT",
    path: "/api/public-presence/admin/waitlist/export",
    method: "GET",
    accept: "text/csv, application/json",
    expectedStatuses: [200, 401, 403],
    expectedContentTypes: ["text/csv", "application/json"],
    coverageIds: ["SMOKE-API-WAITLIST-EXPORT"],
  },
  {
    id: "SMOKE-PROBE-CATALOG-REALTIME",
    path: "/api/realtime/account/events?topic=account%3Atopology-smoke%3Alistings",
    method: "GET",
    accept: "text/event-stream, application/json",
    expectedStatuses: [200, 401, 403],
    expectedContentTypes: ["text/event-stream", "application/json"],
    coverageIds: ["SMOKE-API-CATALOG-REALTIME"],
  },
  {
    id: "SMOKE-PROBE-CATALOG-INTEGRATION-JOB-STREAM",
    path: "/api/catalog/source-observations/integration-jobs/topology-smoke/events",
    method: "GET",
    accept: "text/event-stream, application/json",
    expectedStatuses: [200, 401, 403, 404],
    expectedContentTypes: ["text/event-stream", "application/json"],
    coverageIds: ["SMOKE-API-CATALOG-INTEGRATION-JOB-STREAM"],
  },
  {
    id: "SMOKE-PROBE-CATALOG-BULK-JOB-STREAM",
    path: "/api/catalog/source-observations/bulk-jobs/topology-smoke/events",
    method: "GET",
    accept: "text/event-stream, application/json",
    expectedStatuses: [200, 401, 403, 404],
    expectedContentTypes: ["text/event-stream", "application/json"],
    coverageIds: ["SMOKE-API-CATALOG-BULK-JOB-STREAM"],
  },
  {
    id: "SMOKE-PROBE-CATALOG-AUTHORING-JOB-STREAM",
    path: "/api/catalog/bulk-authoring-jobs/topology-smoke/events",
    method: "GET",
    accept: "text/event-stream, application/json",
    expectedStatuses: [200, 401, 403, 404],
    expectedContentTypes: ["text/event-stream", "application/json"],
    coverageIds: ["SMOKE-API-CATALOG-AUTHORING-JOB-STREAM"],
  },
];

// The probes above accept a refusal, so they pass on an API server that does not recognize the caller's session. Each
// of these reads must give the one status that a recognized admin gets, with its answer. There is one for every
// context that either API server may answer. `needs` is the permission a read asks for, or null when being signed in
// is enough. An admin without it is refused with 403, where a caller nobody recognizes gets 401. A context is read that
// way when it has no read an admin may make.
export const ADMIN_DEPLOYED_SIGNED_IN_READS = [
  {
    id: "SMOKE-READ-NOTIFICATIONS-UNREAD",
    context: "notifications",
    path: "/api/notifications/center/unread-count",
    needs: "accounts.view",
    status: 200,
    answerKey: "unread",
  },
  {
    id: "SMOKE-READ-NOTIFICATIONS-PREFERENCES",
    context: "notifications",
    path: "/api/notifications/preferences",
    needs: "accounts.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-COLLECTIONS-SAVED-LISTS",
    context: "collections",
    path: "/api/collections/saved-lists",
    needs: "accounts.view",
    status: 200,
    answerKey: "savedLists",
  },
  {
    id: "SMOKE-READ-SETTLEMENT-ADJUSTMENTS",
    context: "settlement",
    path: "/api/settlement/wallet-adjustments?limit=1",
    needs: "wallet-adjustments.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-DISCOVERY-PRODUCT-ALERTS",
    context: "discovery",
    path: "/api/marketplace/account/product-alerts",
    needs: "accounts.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-MARKETPLACE-LISTING-LIMITS",
    context: "marketplace",
    path: "/api/marketplace/listing-gate-policy",
    needs: "platform-policy.view",
    status: 200,
    answerKey: "policy_key",
  },
  {
    id: "SMOKE-READ-ORDERING-POSTAGE-POLICY",
    context: "ordering",
    path: "/api/marketplace/admin/postage-policies/active",
    needs: "postage-policies.view",
    status: 200,
    answerKey: "payload",
  },
  {
    id: "SMOKE-READ-PAYMENTS-FEE-POLICY-REFUSED",
    context: "payments",
    path: "/api/marketplace/account/marketplace-checkout-fee-policy",
    needs: "orders.view",
    status: 403,
    answerKey: "error",
  },
  {
    id: "SMOKE-READ-CHECKOUT-SELL-LIST",
    context: "checkout",
    path: "/api/marketplace/account/sell-list",
    needs: null,
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-CHANNELS-CONNECTIONS-REFUSED",
    context: "channels",
    path: "/api/channels/connections?limit=1",
    needs: "channels.view",
    status: 403,
    answerKey: "error",
  },
  {
    id: "SMOKE-READ-FULFILLMENT-SHIPMENTS-REFUSED",
    context: "fulfillment",
    path: "/api/marketplace/account/shipments?limit=1",
    needs: "fulfillment.view",
    status: 403,
    answerKey: "error",
  },
  {
    id: "SMOKE-READ-PLATFORM-OPERATIONS-SUPPORT-QUEUE",
    context: "platform-operations",
    path: "/api/marketplace/support-requests/ops?limit=1",
    needs: "support.platform.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-PRICING-REPRICING-BUDGET-REFUSED",
    context: "pricing",
    path: "/api/marketplace/account/repricing-policies/budget",
    needs: "pricing.view",
    status: 403,
    answerKey: "error",
  },
  {
    id: "SMOKE-READ-PUBLIC-PRESENCE-WAITLIST-METRICS",
    context: "public-presence",
    path: "/api/public-presence/admin/waitlist/metrics",
    needs: "public-presence.view",
    status: 200,
    answerKey: "total_count",
  },
  {
    id: "SMOKE-READ-CATALOG-DIMENSIONS",
    context: "catalog",
    path: "/api/catalog/dimensions?limit=1",
    needs: "catalog.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-COMMERCIAL-TERMS-SCHEDULES",
    context: "commercial-terms",
    path: "/api/commercial-terms/schedules?limit=1",
    needs: "commercial-terms.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-CUSTOMER-FEEDBACK-DASHBOARD",
    context: "customer-feedback",
    path: "/api/customer-feedback",
    needs: "platform-feedback.view",
    status: 200,
    answerKey: "analytics",
  },
  {
    id: "SMOKE-READ-IDENTITY-PREFERENCES",
    context: "identity",
    path: "/api/identity/preferences",
    needs: null,
    status: 200,
    answerKey: "userId",
  },
  {
    id: "SMOKE-READ-AUTH-PASSKEYS",
    context: "auth",
    path: "/api/auth/passkeys",
    needs: null,
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-INVENTORY-RECOVERED-ITEMS",
    context: "inventory",
    path: "/api/inventory/recovered-items?limit=1",
    needs: "recovered-inventory.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-PLATFORM-CONTROL-ATTENTION",
    context: "platform-control",
    path: "/api/platform/operations-attention",
    needs: null,
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-POLICY-CONSOLE-POLICIES",
    context: "policy-console",
    path: "/api/platform/policy-console",
    needs: "platform-policy.view",
    status: 200,
    answerKey: "items",
  },
  {
    id: "SMOKE-READ-CATALOG-PROMOTIONS-CONTROLS",
    context: "catalog-promotions",
    path: "/api/catalog/source-observations/integration-control-plane/rollout-evidence",
    needs: "catalog.view",
    status: 200,
    answerKey: "policyGeneratedAt",
  },
  {
    id: "SMOKE-READ-OPERATOR-SESSION",
    context: "operator-session",
    path: "/api/catalog/operator-session",
    needs: "catalog.view",
    status: 200,
    answerKey: "grant",
  },
  {
    id: "SMOKE-READ-SELLER-DESK-QUEUE-REFUSED",
    context: "seller-desk",
    path: "/api/marketplace/account/seller-attention-queue",
    needs: "fulfillment.view",
    status: 403,
    answerKey: "error",
  },
];

function requiresFulfillmentPostage(row) {
  return row.coverageIds.includes(ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID);
}

function apiDependencyForCoverageId(coverageId) {
  return ADMIN_WEB_API_DEPENDENCIES.find((dependency) => dependency.smokeCoverageId === coverageId);
}

function isMandatoryProductionPlatformDisabledProbe(probe) {
  return probe.coverageIds.includes("SMOKE-API-PLATFORM-PROJECTIONS");
}

function supportsDeployedApiProbeForTopology(probe, topologyMode) {
  if (topologyMode !== "production-platform-disabled") {
    return true;
  }

  if (isMandatoryProductionPlatformDisabledProbe(probe)) {
    return true;
  }

  return probe.coverageIds.some((coverageId) => {
    const expectation = apiDependencyForCoverageId(coverageId)?.topologyExpectations?.[topologyMode] ?? "";
    return expectation.includes("platform-api landing route") || expectation.includes("admin public ingress");
  });
}

export function selectAdminDeployedPageSmokeRows(options = {}) {
  const { requireFulfillmentPostage = true } = options;
  return ADMIN_DEPLOYED_PAGE_SMOKE_ROWS.filter((row) => requireFulfillmentPostage || !requiresFulfillmentPostage(row));
}

export function selectAdminDeployedSignedInReads({ topologyMode = "staging" } = {}) {
  return topologyMode === "production-platform-disabled" ? [] : ADMIN_DEPLOYED_SIGNED_IN_READS;
}

export function selectAdminDeployedApiSmokeProbes(options = {}) {
  const { requireFulfillmentPostage = true, topologyMode = "staging" } = options;
  return ADMIN_DEPLOYED_API_SMOKE_PROBES.filter(
    (probe) =>
      (requireFulfillmentPostage || !requiresFulfillmentPostage(probe)) &&
      supportsDeployedApiProbeForTopology(probe, topologyMode),
  );
}
