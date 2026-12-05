import { requireActorFromAuthApi } from "@chase-sets/platform-runtime/auth";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { loadFeedbackAttentionRouteData } from "../../api/request-client";
import { FeedbackAttentionSurface } from "../attention-surface";
import { t } from "../localization/translator";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireActorFromAuthApi({
    request,
    sessionPath: "admin/session",
    signInPath: "/access/sign-in",
    permission: "support.platform.view",
  });
  return loadFeedbackAttentionRouteData(request);
}

export const meta: MetaFunction = () => [{ title: t("customer-feedback.attention.title") }];

export default function CustomerFeedbackAttentionRoute() {
  const data = useLoaderData<typeof loader>();
  return <FeedbackAttentionSurface items={data.items} metrics={data.metrics} caseId={data.caseId} />;
}
