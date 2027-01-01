import type { Fixture, Subject } from "./bench";
import { catalogProviders, seedProviders } from "./catalog-providers-subject";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { platformControl } from "./platform-control-subject";
import { scrydexKey, scrydexTeam } from "./scrydex";

async function seed(urls: ContextUrls): Promise<Fixture> {
  const { callers, secrets } = await platformControl.seed(urls);
  const api = composeTypeScriptApi(urls);
  try {
    await seedProviders(api);
    return { callers, secrets: [...secrets, scrydexKey, scrydexTeam] };
  } finally {
    await api.close();
  }
}

/** The connections to providers. One mount of the native host answers them, and another one knows of the Catalog's. */
export const providerConnections: Subject = {
  ...platformControl,
  control: "platform-control,catalog-providers",
  prefix: "platform",
  grants: {
    ...platformControl.grants,
    catalog: [...(platformControl.grants.catalog ?? []), ...(catalogProviders.grants.catalog ?? [])],
    channels: [...(platformControl.grants.channels ?? []), "SELECT ON channel_connections, channel_connection_health"],
  },
  seed,
};
