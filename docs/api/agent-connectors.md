# Agent Connector Packaging

Every valid `GET /ucp/oauth/authorize` opens interactive OAuth Consent or sign-in, never a code callback. Invalid authorization requests retain their JSON 400 responses. Signed-out, agent-bearer, and guest-checkout actors are sent through sign-in. The browser shows the client-provided name, redirect origin, active account, and requested scopes. Only a same-origin native `POST /ucp/oauth/authorize` with a valid session-bound, single-use consent token and `decision=approve` returns a code. Deny returns `error=access_denied` with the original state. Consent expires after ten minutes; switching accounts starts a new authorization request. Token exchange, refresh, introspection, and revocation are unchanged.

Chase Sets publishes connector packaging for the native MCP endpoint from the source-of-truth MCP registry in `infrastructure/platform-runtime/mcp-contracts.ts`.

Generated artifacts:

- [Native MCP registration](./agent-connectors/native-mcp-registration.json): shared endpoint, OAuth, tool, and resource registration metadata.
- [Claude directory manifest](./agent-connectors/claude-directory.manifest.json): Claude remote MCP directory submission metadata.
- [ChatGPT app manifest](./agent-connectors/chatgpt-app.manifest.json): ChatGPT app registration metadata for the native MCP endpoint.
- [Gemini manifest](./agent-connectors/gemini.manifest.json): Gemini connector registration metadata.

Regenerate with:

```powershell
pnpm run generate:agent-connector-packaging
```

The manifests use `https://<marketplace-host>` as a deployment placeholder and include no secrets. OAuth metadata is intentionally truthful to the current runtime: Chase Sets exposes RFC 9728 protected-resource metadata at `/.well-known/oauth-protected-resource`, Authorization Code with PKCE for public clients through `/.well-known/oauth-authorization-server`, `/ucp/oauth/authorize`, and `/ucp/oauth/token`, and RFC 7591 dynamic public-client registration at `/ucp/oauth/register`. Agent platforms may also use a trusted Client ID Metadata Document URL as `client_id`. `/ucp/oauth/token` answers `invalid_grant` when a sent `client_id` is not the one the code was made for, and leaves the code usable by its own client. A public client may leave `client_id` out, because PKCE still applies. The token endpoint is rate limited by client address, and all its answers carry `Cache-Control: no-store`. Each API process reads at most 16 Client ID Metadata Documents at once; a request that finds no free place within five seconds gets `503` `temporarily_unavailable` with `Retry-After`.
