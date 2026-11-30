import { t } from "../../localization/translator";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { type Blueprint } from "../../../../support/client-support/contracts";
import { createCatalogRequestApiClient } from "../../../../support/request-support/api-client";
import { catalogRealtimeRouteTopics } from "../../../../support/realtime-support/topics";
import { loadCatalogListRouteData } from "../../../../support/shell-support/list-query-state";
import { useCatalogRealtimeRevalidation } from "../../../../support/shell-support/ui/realtime-revalidation";
import { BlueprintListPage } from "../blueprint-list-page";

export async function loader({ request }: LoaderFunctionArgs) {
  const api = createCatalogRequestApiClient(request);
  return loadCatalogListRouteData<Blueprint>(request, (query) => api.listBlueprints(query));
}

export const meta: MetaFunction = () => [{ title: t("catalog.routes.admin.blueprints.blueprints.catalog.admin") }];

export default function BlueprintsRoute() {
  const routeData = useLoaderData<typeof loader>();
  useCatalogRealtimeRevalidation(catalogRealtimeRouteTopics.blueprints());
  return <BlueprintListPage data={routeData.data} query={routeData.query} />;
}
