import { t } from "../../localization/translator";
import type { MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { CatalogIntegrationsSurfaceRouteView } from "../integrations-surface-route-view";
import { loader } from "../route-support/admin-integrations/health-loader";

export { healthCommandAction as action } from "../route-support/admin-integrations/surface-command-action";
export { loader } from "../route-support/admin-integrations/health-loader";

export const meta: MetaFunction = () => [{ title: t("catalog.routes.admin.integrationsHealth.health.catalog.admin") }];

// Integration health surface (/admin/integrations/health). Thin composition root
// that renders the shared surface view for the "health" audience surface (health
// triage and the audit timeline).
export default function IntegrationsHealthRoute() {
  const routeData = useLoaderData<typeof loader>();
  return <CatalogIntegrationsSurfaceRouteView surface="health" routeData={routeData} />;
}
