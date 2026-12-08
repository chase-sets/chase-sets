import type { AgentGrantRevocations } from "../../features/agent-grants/api/revocation";
import type { LinkedPlatformAuthorizationStore } from "../ucp-support/linked-platform-authorizations";
import type { IdentityServices } from "./services";

export type UcpOAuthLinkedPlatformAuthorizations = Pick<
  LinkedPlatformAuthorizationStore,
  | "grant"
  | "resolveToken"
  | "resolveRevocationToken"
  | "revokeToken"
  | "revokeAuthorization"
  | "rotateRefreshToken"
  | "listForAccount"
>;

export type UcpOAuthAgentGrantRevocations = Pick<
  AgentGrantRevocations,
  "admit" | "advance" | "isActivated" | "read" | "readProgress" | "withActiveGrant"
> &
  Partial<Pick<AgentGrantRevocations, "withMode">>;

type MountedOwners = Pick<IdentityServices, "linkedPlatformAuthorizations" | "agentGrantRevocations">;

function readProperty(owner: unknown, key: string): unknown {
  return owner && typeof owner === "object" ? Reflect.get(owner, key) : undefined;
}

function readMountedOwner<Owner extends keyof MountedOwners>(services: unknown, capability: Owner) {
  const owner = readProperty(services, capability);
  return {
    present: owner != null,
    has<Method extends keyof MountedOwners[Owner] & string>(key: Method): boolean {
      return readProperty(owner, key) != null;
    },
    require<Method extends keyof MountedOwners[Owner] & string>(
      key: Method,
      receiver: "owner" | "caller" = "owner",
    ): MountedOwners[Owner][Method] {
      const method = readProperty(owner, key);
      if (typeof method !== "function") throw new Error(`Identity ${capability}.${key} is unavailable.`);
      return (receiver === "owner" ? method.bind(owner) : method) as MountedOwners[Owner][Method];
    },
  };
}

function readLinkedPlatformAuthorizations(services: unknown): UcpOAuthLinkedPlatformAuthorizations {
  const linked = () => readMountedOwner(services, "linkedPlatformAuthorizations");

  // Resolve methods independently and only when used, not when registering routes.
  return {
    get grant() {
      return linked().require("grant");
    },
    get resolveToken() {
      return linked().require("resolveToken");
    },
    get resolveRevocationToken() {
      return linked().require("resolveRevocationToken");
    },
    get revokeToken() {
      return linked().require("revokeToken");
    },
    get revokeAuthorization() {
      return linked().require("revokeAuthorization");
    },
    get rotateRefreshToken() {
      return linked().require("rotateRefreshToken");
    },
    get listForAccount() {
      return linked().require("listForAccount");
    },
  };
}

export function readIdentityMountedAgentAuthorizations(services: unknown) {
  const revocations = readMountedOwner(services, "agentGrantRevocations");
  const agentGrantRevocations: UcpOAuthAgentGrantRevocations | undefined = !revocations.present
    ? undefined
    : {
        get withMode() {
          return revocations.has("withMode") ? revocations.require("withMode", "caller") : undefined;
        },
        get admit() {
          return revocations.require("admit");
        },
        // Resume only uses advance if the revocation is not already complete.
        advance(state, context) {
          return revocations.require("advance", "caller").call(this, state, context);
        },
        get isActivated() {
          return revocations.require("isActivated");
        },
        get read() {
          return revocations.require("read");
        },
        get readProgress() {
          return revocations.require("readProgress");
        },
        get withActiveGrant() {
          return revocations.require("withActiveGrant");
        },
      };
  const grantActivity: Pick<AgentGrantRevocations, "isActiveGrant"> | undefined = !revocations.present
    ? undefined
    : {
        get isActiveGrant() {
          return revocations.require("isActiveGrant");
        },
      };
  return {
    get linkedPlatformAuthorizations() {
      return readLinkedPlatformAuthorizations(services);
    },
    agentGrantRevocations,
    grantActivity,
    get withActiveGrants() {
      return revocations.has("withActiveGrants") ? revocations.require("withActiveGrants", "caller") : undefined;
    },
  };
}
