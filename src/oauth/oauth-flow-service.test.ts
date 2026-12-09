import type { IConnectionStore, StoredConnection } from "../connection-store.ts";
import type {
  ActionExecutor,
  CredentialValidators,
  OAuthAuthorizationOption,
  ProviderDefinition,
  ResolvedCredential,
} from "../core/types.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { ISecretCodec } from "../server/secrets/secret-codec-core.ts";
import type { IOAuthClientConfigStore, OAuthClientConfig } from "./oauth-client-config-service.ts";
import type { IOAuthStateStore, OAuthAuthorizationState } from "./oauth-flow-service.ts";
import type { ProviderOAuthRuntime } from "./oauth-token.ts";

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { ConnectionService } from "../connection-service.ts";
import { provider as microsoftTeamsProvider } from "../providers/microsoft_teams/definition.ts";
import { provider as slackProvider } from "../providers/slack/definition.ts";
import { provider as slackbotProvider } from "../providers/slackbot/definition.ts";
import { executors as slackbotExecutors } from "../providers/slackbot/executors.ts";
import { provider as tencentDocsProvider } from "../providers/tencent_docs/definition.ts";
import { provider as zoomProvider } from "../providers/zoom/definition.ts";
import { AesGcmSecretCodec } from "../server/secrets/secret-codec.ts";
import { SqliteRuntimeDatabase } from "../server/storage/sqlite/runtime-store.ts";
import { OAuthClientConfigService } from "./oauth-client-config-service.ts";
import { OAuthFlowService } from "./oauth-flow-service.ts";

const requestDatabases: SqliteRuntimeDatabase[] = [];
afterEach(() => {
  for (const database of requestDatabases.splice(0)) database.close();
});

const oauthProvider: ProviderDefinition = {
  service: "example",
  displayName: "Example",
  categories: ["Developer Tools"],
  authTypes: ["oauth2"],
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/oauth/authorize",
      tokenUrl: "https://example.com/oauth/token",
      scopes: ["read", "write"],
      tokenEndpointAuthMethod: "client_secret_post",
      clientConfigFields: [
        {
          key: "tenant",
          label: "Tenant",
          inputType: "text",
          required: true,
          secret: false,
        },
      ],
    },
  ],
  actions: [],
};

const selectableOAuthProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "selectable",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/oauth/authorize",
      tokenUrl: "https://example.com/oauth/token",
      scopes: ["core", "base", "middle", "feature"],
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationOptions: [
        authorizationOption("core", true),
        authorizationOption("base"),
        authorizationOption("middle", false, ["base"]),
        authorizationOption("feature", false, ["middle"]),
      ],
    },
  ],
};

// The "feature" option names an optional scope: off the default consent, requested by selection or
// by a client config that names it.
const optionalScopeOAuthProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "optional",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/oauth/authorize",
      tokenUrl: "https://example.com/oauth/token",
      scopes: ["core"],
      optionalScopes: ["feature"],
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationOptions: [authorizationOption("core", true), authorizationOption("feature")],
    },
  ],
};

function authorizationOption(id: string, required = false, requires?: string[]): OAuthAuthorizationOption {
  return {
    id,
    label: id,
    description: `${id} access.`,
    required,
    defaultSelected: required,
    risk: "standard",
    requires,
  };
}

const pkceOAuthProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "pkce",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://pkce.example.com/oauth/authorize",
      tokenUrl: "https://pkce.example.com/oauth/token",
      scopes: ["read"],
      tokenEndpointAuthMethod: "client_secret_basic",
      pkce: {
        method: "S256",
      },
      clientConfigFields: [
        {
          key: "appBearerToken",
          label: "App Bearer Token",
          inputType: "password",
          required: false,
          secret: true,
          location: "secretExtra",
        },
      ],
    },
  ],
};

const callbackParameterOAuthProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "callback_parameter",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/oauth/authorize",
      tokenUrl: "https://example.com/oauth/token",
      scopes: ["read"],
      tokenEndpointAuthMethod: "client_secret_post",
      tokenRequestCallbackParameters: ["employer"],
    },
  ],
};

const customOAuthProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "custom_oauth",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/{tenant}/authorize",
      tokenUrl: "https://example.com/{tenant}/token",
      refreshTokenUrl: "https://example.com/{tenant}/refresh",
      scopes: ["read", "write"],
      scopeSeparator: ",",
      tokenEndpointAuthMethod: "client_secret_post",
      tokenRequestFormat: "json",
      authorizationRequestFields: {
        clientId: "app_id",
        responseType: false,
      },
      tokenRequestFields: {
        code: "auth_code",
        clientId: "app_id",
        clientSecret: "secret",
        authorizationCode: {
          grantType: false,
          redirectUri: false,
          state: "state",
        },
      },
      tokenResponseEnvelope: {
        dataField: "data",
        codeField: "code",
        successCode: 0,
        messageField: "message",
      },
      clientConfigFields: [
        {
          key: "tenant",
          label: "Tenant",
          inputType: "text",
          required: true,
          secret: false,
          defaultValue: "common",
        },
      ],
    },
  ],
};

const baseUrlOAuthProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "base_url_oauth",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "{+baseUrl}/oauth/{tenant}/authorize",
      tokenUrl: "{+baseUrl}/oauth/{tenant}/token",
      scopes: ["read"],
      tokenEndpointAuthMethod: "client_secret_post",
      clientConfigFields: [
        {
          key: "baseUrl",
          label: "Base URL",
          inputType: "text",
          required: true,
          secret: false,
        },
        {
          key: "tenant",
          label: "Tenant",
          inputType: "text",
          required: true,
          secret: false,
        },
      ],
    },
  ],
};

const overrideAuthorizationParamsProvider: ProviderDefinition = {
  ...oauthProvider,
  service: "override_oauth",
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/oauth/authorize",
      tokenUrl: "https://example.com/oauth/token",
      scopes: ["read"],
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationParams: {
        client_id: "static-client-id",
        code_challenge: "static-code-challenge",
        redirect_uri: "https://evil.example.com/callback",
        state: "static-state",
      },
      pkce: {
        method: "S256",
      },
    },
  ],
};

describe("OAuthFlowService", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("builds an authorization URL from user-provided client config", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: " default ",
      },
    });

    await expect(services.clientConfigs.getConfig("example")).resolves.toMatchObject({
      extra: {
        tenant: "default",
      },
    });

    const started = await services.flow.startAuthorization({ service: "example", connectionName: "work" });
    const authorizationUrl = new URL(started.authorizationUrl);

    expect(authorizationUrl.origin).toBe("https://example.com");
    expect(authorizationUrl.searchParams.get("client_id")).toBe("client-id");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe("http://localhost:3000/oauth/callback");
    expect(authorizationUrl.searchParams.get("scope")).toBe("read write");
    expect(authorizationUrl.searchParams.get("state")).toBe(started.state);
    expect(await services.states.take(started.state)).toMatchObject({
      service: "example",
      connectionName: "work",
    });
  });

  it.each(["authorization", "connection request"])("preserves Tencent Docs scope=all for %s", async (entry) => {
    const services = createServices([{ ...tencentDocsProvider, actions: [] }]);
    await services.clientConfigs.upsertConfig({
      service: "tencent_docs",
      clientId: "client-id",
      clientSecret: "client-secret",
    });

    const started =
      entry === "authorization"
        ? await services.flow.startAuthorization({ service: "tencent_docs" })
        : await services.flow.startConnectionRequest({ service: "tencent_docs", owner: "test-owner" });
    const url = new URL(started.authorizationUrl);

    expect(url.searchParams.getAll("scope")).toEqual(["all"]);
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/oauth/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBeTruthy();
  });

  // A provider registered with a custom app scheme carries its own redirect:
  // the authorize URL and the code exchange send the SAME value, and a provider
  // configured without one keeps the runtime callback on both legs.
  it.each(["authorization", "connection request"])(
    "carries a configured redirect URI override on the %s authorize URL and its code exchange",
    async (entry) => {
      const services = createServices([oauthProvider, pkceOAuthProvider]);
      await services.clientConfigs.upsertConfig({
        service: "example",
        clientId: "client-id",
        clientSecret: "client-secret",
        extra: { tenant: "default" },
        redirectUri: "app://oauth/callback",
      });
      await services.clientConfigs.upsertConfig({
        service: "pkce",
        clientId: "client-id",
        clientSecret: "client-secret",
      });
      const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        Response.json({ access_token: "access-token", token_type: "Bearer" }),
      );
      vi.stubGlobal("fetch", fetcher);

      for (const [service, redirectUri] of [
        ["example", "app://oauth/callback"],
        ["pkce", "http://localhost:3000/oauth/callback"],
      ] as const) {
        const started =
          entry === "authorization"
            ? await services.flow.startAuthorization({ service })
            : await services.flow.startConnectionRequest({ service, owner: "test-owner" });
        const authorizationUrl = new URL(started.authorizationUrl);
        expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
        const state = "state" in started ? started.state : started.stateHandle;
        await services.flow.completeAuthorization({ state, code: `${service}-code` });
        const tokenBody = fetcher.mock.calls.at(-1)?.[1]?.body;
        expect(tokenBody).toBeInstanceOf(URLSearchParams);
        expect((tokenBody as URLSearchParams).get("redirect_uri")).toBe(redirectUri);
        expect((tokenBody as URLSearchParams).get("code")).toBe(`${service}-code`);
      }
    },
  );

  it.each(["authorization", "connection request"])(
    "repeats the %s redirect URI on the code exchange after the client config changes",
    async (entry) => {
      const services = createServices([oauthProvider]);
      const configure = (redirectUri?: string) =>
        services.clientConfigs.upsertConfig({
          service: "example",
          clientId: "client-id",
          clientSecret: "client-secret",
          extra: { tenant: "default" },
          redirectUri,
        });
      await configure("app://oauth/callback");
      const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        Response.json({ access_token: "access-token", token_type: "Bearer" }),
      );
      vi.stubGlobal("fetch", fetcher);

      const started =
        entry === "authorization"
          ? await services.flow.startAuthorization({ service: "example" })
          : await services.flow.startConnectionRequest({ service: "example", owner: "test-owner" });
      expect(new URL(started.authorizationUrl).searchParams.get("redirect_uri")).toBe("app://oauth/callback");
      // The administrator removes the override while the browser is at the provider.
      await configure(undefined);
      await services.flow.completeAuthorization({
        state: "state" in started ? started.state : started.stateHandle,
        code: "code",
      });

      const tokenBody = fetcher.mock.calls.at(-1)?.[1]?.body as URLSearchParams;
      expect(tokenBody.get("redirect_uri")).toBe("app://oauth/callback");
    },
  );

  it("falls back to the client config redirect for a pending state that predates the recorded redirect", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: { tenant: "default" },
      redirectUri: "app://oauth/callback",
    });
    await services.states.set({
      service: "example",
      retirementGeneration: await services.connections.getRetirementGeneration("example"),
      state: "legacy-state",
      createdAt: new Date().toISOString(),
    });
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ access_token: "access-token", token_type: "Bearer" }),
    );
    vi.stubGlobal("fetch", fetcher);

    await services.flow.completeAuthorization({ state: "legacy-state", code: "code" });

    const tokenBody = fetcher.mock.calls.at(-1)?.[1]?.body as URLSearchParams;
    expect(tokenBody.get("redirect_uri")).toBe("app://oauth/callback");
  });

  it("uses the requested scope subset from the OAuth client config", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: { tenant: "default" },
      requestedScopes: ["read"],
    });

    const started = await services.flow.startAuthorization({ service: "example" });

    expect(new URL(started.authorizationUrl).searchParams.get("scope")).toBe("read");
  });

  it("resolves transitive option requirements and preserves the selected scopes", async () => {
    const services = createServices([selectableOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "selectable",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" })),
    );

    const started = await services.flow.startAuthorization({
      service: "selectable",
      authorizationOptionIds: ["feature"],
    });
    expect(new URL(started.authorizationUrl).searchParams.get("scope")).toBe("core base middle feature");

    await services.flow.completeAuthorization({ state: started.state, code: "code" });
    await expect(services.connections.getCredential("selectable")).resolves.toMatchObject({
      profile: { grantedScopes: ["core", "base", "middle", "feature"] },
    });
  });

  it("requests an optional scope only when an authorization option or the client config names it", async () => {
    const services = createServices([optionalScopeOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "optional",
      clientId: "client-id",
      clientSecret: "client-secret",
    });

    const unnamed = await services.flow.startAuthorization({ service: "optional" });
    expect(new URL(unnamed.authorizationUrl).searchParams.get("scope")).toBe("core");

    const selected = await services.flow.startAuthorization({
      service: "optional",
      authorizationOptionIds: ["feature"],
    });
    expect(new URL(selected.authorizationUrl).searchParams.get("scope")).toBe("core feature");

    await services.clientConfigs.upsertConfig({
      service: "optional",
      clientId: "client-id",
      clientSecret: "client-secret",
      requestedScopes: ["core", "feature"],
    });
    const configured = await services.flow.startAuthorization({ service: "optional" });
    expect(new URL(configured.authorizationUrl).searchParams.get("scope")).toBe("core feature");
  });

  it("requires OAuth client config before authorization", async () => {
    const services = createServices([oauthProvider]);

    await expect(services.flow.startAuthorization({ service: "example" })).rejects.toMatchObject({
      code: "oauth_client_config_required",
    });
  });

  it("keeps an allowed connection-scoped OAuth client through callback", async () => {
    const services = createServices([customOAuthProvider], {
      allowedCustomOAuth: ["custom_oauth"],
      secretCodec: new AesGcmSecretCodec("oauth-test-key"),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ code: 0, data: { access_token: "access-token", token_type: "Bearer" } })),
    );

    const started = await services.flow.startAuthorization({
      service: "custom_oauth",
      connectionName: "tenant-a",
      clientConfig: {
        clientId: "custom-client-id",
        clientSecret: "custom-client-secret",
        requestedScopes: ["read"],
        extra: { tenant: "tenant-a" },
      },
    });
    expect(new URL(started.authorizationUrl).searchParams.get("app_id")).toBe("custom-client-id");
    expect(new URL(started.authorizationUrl).searchParams.get("scope")).toBe("read");
    expect(await services.states.take(started.state)).toMatchObject({
      clientConfig: {
        clientId: "custom-client-id",
        clientSecret: "custom-client-secret",
        requestedScopes: ["read"],
      },
    });

    const second = await services.flow.startAuthorization({
      service: "custom_oauth",
      connectionName: "tenant-a",
      clientConfig: {
        clientId: "custom-client-id",
        clientSecret: "custom-client-secret",
        requestedScopes: ["read"],
        extra: { tenant: "tenant-a" },
      },
    });
    await services.flow.completeAuthorization({ state: second.state, code: "code" });
    await expect(services.connections.getCredential("custom_oauth", "tenant-a")).resolves.toMatchObject({
      metadata: {
        oauthClientConfig: {
          clientId: "custom-client-id",
          clientSecret: "custom-client-secret",
          requestedScopes: ["read"],
          extra: { tenant: "tenant-a" },
        },
      },
    });
  });

  it("rejects failed profile validation and allows retrying with the same custom client input", async () => {
    const validate = vi
      .fn()
      .mockRejectedValueOnce(new Error("profile unavailable"))
      .mockResolvedValue({
        profile: { accountId: "account-1", displayName: "Example user" },
      });
    const services = createServices([customOAuthProvider], {
      allowedCustomOAuth: ["custom_oauth"],
      secretCodec: new AesGcmSecretCodec("oauth-test-key"),
      validators: { oauth2: validate },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ code: 0, data: { access_token: "access-token", token_type: "Bearer" } })),
    );
    const input = {
      service: "custom_oauth",
      connectionName: "tenant-a",
      clientConfig: {
        clientId: "custom-client-id",
        clientSecret: "custom-client-secret",
        requestedScopes: ["read"],
        extra: { tenant: "tenant-a" },
      },
    };

    const first = await services.flow.startAuthorization(input);
    await expect(services.flow.completeAuthorization({ state: first.state, code: "first-code" })).rejects.toMatchObject(
      {
        code: "credential_verification_failed",
        message: "profile unavailable",
      },
    );
    await expect(services.connections.listConnections()).resolves.toEqual([]);
    await expect(services.states.take(first.state)).resolves.toBeUndefined();

    const retry = await services.flow.startAuthorization(input);
    expect(retry.state).not.toBe(first.state);
    await expect(
      services.flow.completeAuthorization({ state: retry.state, code: "retry-code" }),
    ).resolves.toMatchObject({
      connected: true,
    });
    await expect(services.connections.getCredential("custom_oauth", "tenant-a")).resolves.toMatchObject({
      profile: { accountId: "account-1" },
      metadata: { oauthClientConfig: input.clientConfig },
    });
  });

  it("rejects connection-scoped OAuth clients outside the deployment allowlist", async () => {
    const services = createServices([customOAuthProvider], {
      allowedCustomOAuth: ["github"],
      secretCodec: new AesGcmSecretCodec("oauth-test-key"),
    });

    await expect(
      services.flow.startAuthorization({
        service: "custom_oauth",
        clientConfig: { clientId: "client-id", clientSecret: "client-secret", extra: { tenant: "tenant" } },
      }),
    ).rejects.toMatchObject({
      code: "oauth_custom_app_not_allowed",
    });
  });

  it("requires declared OAuth client config fields", async () => {
    const services = createServices([oauthProvider]);

    await expect(
      services.clientConfigs.upsertConfig({
        service: "example",
        clientId: "client-id",
        clientSecret: "client-secret",
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: "tenant is required.",
    });
  });

  it("does not let static authorization params override generated OAuth invariants", async () => {
    const services = createServices([overrideAuthorizationParamsProvider]);
    await services.clientConfigs.upsertConfig({
      service: "override_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
    });

    const started = await services.flow.startAuthorization({ service: "override_oauth" });
    const authorizationUrl = new URL(started.authorizationUrl);

    expect(authorizationUrl.searchParams.get("client_id")).toBe("client-id");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe("http://localhost:3000/oauth/callback");
    expect(authorizationUrl.searchParams.get("state")).toBe(started.state);
    expect(authorizationUrl.searchParams.get("code_challenge")).not.toBe("static-code-challenge");
  });

  it("stores completed OAuth credentials under the requested connection name", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" })),
    );

    const started = await services.flow.startAuthorization({ service: "example", connectionName: "work" });
    await expect(services.flow.completeAuthorization({ state: started.state, code: "code" })).resolves.toEqual({
      service: "example",
      connected: true,
    });

    await expect(services.connections.getCredential("example", "work")).resolves.toMatchObject({
      authType: "oauth2",
      accessToken: "access-token",
    });
    await expect(services.connections.getCredential("example")).resolves.toBeUndefined();
  });

  it("does not store OAuth credentials when the callback signal is already cancelled", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" })),
    );
    const controller = new AbortController();
    controller.abort();

    const started = await services.flow.startAuthorization({ service: "example" });
    await expect(
      services.flow.completeAuthorization({ state: started.state, code: "code", signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "connection_cancelled",
    });
    await expect(services.connections.getCredential("example")).resolves.toBeUndefined();
  });

  it("keeps the Slack bot install identity and excludes top-level tokens from metadata", async () => {
    const services = createServices([{ ...slackbotProvider, actions: [] }]);
    await services.clientConfigs.upsertConfig({
      service: "slackbot",
      clientId: "bot-client-id",
      clientSecret: "bot-client-secret",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-bot-secret",
          refresh_token: "xoxe-refresh-secret",
          token_type: "bot",
          expires_in: 43_200,
          scope: "chat:write,im:write",
          bot_user_id: "UBOT0001",
          app_id: "A0APP0001",
          team: { id: "T0TEAM001", name: "Example Workspace" },
          authed_user: { id: "U0ADMIN01", access_token: "xoxp-user-secret", refresh_token: "xoxe-user-secret" },
        }),
      ),
    );

    const started = await services.flow.startAuthorization({ service: "slackbot" });
    await services.flow.completeAuthorization({ state: started.state, code: "bot-code" });

    const credential = await services.connections.getCredential("slackbot");
    expect(credential).toMatchObject({
      authType: "oauth2",
      accessToken: "xoxb-bot-secret",
      metadata: {
        bot_user_id: "UBOT0001",
        app_id: "A0APP0001",
        team: { id: "T0TEAM001", name: "Example Workspace" },
        authed_user: { id: "U0ADMIN01" },
      },
    });
    if (credential?.authType !== "oauth2") throw new Error("Expected an OAuth credential");
    const metadata = JSON.stringify(credential.metadata);
    expect(metadata).not.toContain("xoxb-bot-secret");
    expect(metadata).not.toContain("xoxe-refresh-secret");

    // Reading installation metadata needs no additional request with a fresh credential.
    const slackRequests = vi.mocked(fetch).mock.calls.length;
    const install = slackbotExecutors["slackbot.get_installation"]!;
    await expect(
      install({}, { getCredential: async (service) => services.connections.getCredential(service) }),
    ).resolves.toMatchObject({
      ok: true,
      output: {
        teamId: "T0TEAM001",
        teamName: "Example Workspace",
        authedUserId: "U0ADMIN01",
        botUserId: "UBOT0001",
        appId: "A0APP0001",
      },
    });
    expect(vi.mocked(fetch).mock.calls.length).toBe(slackRequests);
  });

  it("uses separate Slack user and bot authorization paths with the same OAuth app", async () => {
    const services = createServices([
      { ...slackProvider, actions: [] },
      { ...slackbotProvider, actions: [] },
    ]);
    for (const service of ["slack", "slackbot"]) {
      await services.clientConfigs.upsertConfig({
        service,
        clientId: "shared-client-id",
        clientSecret: "shared-client-secret",
      });
    }
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/oauth.v2.user.access")) {
        return Response.json({
          ok: true,
          access_token: "xoxp-user-access",
          refresh_token: "user-refresh",
          token_type: "Bearer",
          expires_in: 43_200,
          scope: "channels:read,chat:write,search:read",
        });
      }
      return Response.json({
        ok: true,
        access_token: "bot-access",
        refresh_token: "bot-refresh",
        token_type: "bot",
        expires_in: 43_200,
        scope: "channels:read,chat:write",
      });
    });
    vi.stubGlobal("fetch", fetcher);

    const userStarted = await services.flow.startAuthorization({ service: "slack" });
    const userAuthorizationUrl = new URL(userStarted.authorizationUrl);
    expect(userAuthorizationUrl.pathname).toBe("/oauth/v2_user/authorize");
    expect(userAuthorizationUrl.searchParams.get("scope")).toContain("search:read");
    await services.flow.completeAuthorization({ state: userStarted.state, code: "user-code" });

    const botStarted = await services.flow.startAuthorization({ service: "slackbot" });
    const botAuthorizationUrl = new URL(botStarted.authorizationUrl);
    expect(botAuthorizationUrl.pathname).toBe("/oauth/v2/authorize");
    expect(botAuthorizationUrl.searchParams.get("scope")).not.toContain("search:read");
    await services.flow.completeAuthorization({ state: botStarted.state, code: "bot-code" });

    await expect(services.connections.getCredential("slack")).resolves.toMatchObject({
      authType: "oauth2",
      accessToken: "xoxp-user-access",
      refreshToken: "user-refresh",
      tokenType: "Bearer",
      metadata: {
        rawTokenType: "Bearer",
        scope: "channels:read,chat:write,search:read",
      },
    });
    await expect(services.connections.getCredential("slackbot")).resolves.toMatchObject({
      authType: "oauth2",
      accessToken: "bot-access",
      refreshToken: "bot-refresh",
      tokenType: "bot",
      metadata: {
        rawTokenType: "bot",
        scope: "channels:read,chat:write",
      },
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://slack.com/api/oauth.v2.user.access",
      "https://slack.com/api/oauth.v2.access",
    ]);
  });

  it("isolates Slack custom user clients and accepts the pinned top-level user token response", async () => {
    const services = createServices(
      [
        { ...slackProvider, actions: [] },
        { ...slackbotProvider, actions: [] },
      ],
      {
        allowedCustomOAuth: ["slack"],
        secretCodec: new AesGcmSecretCodec("slack-test-key"),
      },
    );
    await services.clientConfigs.upsertConfig({
      service: "slack",
      clientId: "shared-client",
      clientSecret: "shared-secret",
    });
    const requestedScopes = [
      "channels:read",
      "channels:history",
      "groups:read",
      "groups:history",
      "im:read",
      "im:history",
      "mpim:read",
      "mpim:history",
      "users:read",
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe("https://slack.com/api/oauth.v2.user.access");
        const body = new URLSearchParams(String(init?.body));
        const tenant = body.get("code");
        expect(["tenant-a", "tenant-b"]).toContain(tenant);
        expect(body.get("client_id")).toBe(`${tenant}-client`);
        expect(body.get("client_secret")).toBe(`${tenant}-secret`);
        expect(body.get("redirect_uri")).toBe("http://localhost:3000/oauth/callback");
        return Response.json({
          ok: true,
          access_token: `xoxp-${tenant}`,
          refresh_token: `${tenant}-refresh`,
          token_type: "Bearer",
          expires_in: 43_200,
          scope: requestedScopes.join(","),
        });
      }),
    );
    const attempts = [];
    for (const tenant of ["tenant-a", "tenant-b"]) {
      const started = await services.flow.startAuthorization({
        service: "slack",
        connectionName: tenant,
        clientConfig: { clientId: `${tenant}-client`, clientSecret: `${tenant}-secret`, requestedScopes },
      });
      const url = new URL(started.authorizationUrl);
      expect(`${url.origin}${url.pathname}`).toBe("https://slack.com/oauth/v2_user/authorize");
      expect(url.searchParams.get("client_id")).toBe(`${tenant}-client`);
      expect(url.searchParams.get("scope")?.split(",").sort()).toEqual([...requestedScopes].sort());
      expect(url.searchParams.has("client_secret")).toBe(false);
      expect(url.searchParams.has("user_scope")).toBe(false);
      attempts.push({ tenant, started });
    }
    for (const { tenant, started } of attempts.reverse()) {
      await services.flow.completeAuthorization({ state: started.state, code: tenant });
      await expect(services.connections.getCredential("slack", tenant)).resolves.toMatchObject({
        authType: "oauth2",
        accessToken: `xoxp-${tenant}`,
        refreshToken: `${tenant}-refresh`,
        tokenType: "Bearer",
        metadata: {
          oauthClientConfig: {
            clientId: `${tenant}-client`,
            clientSecret: `${tenant}-secret`,
            requestedScopes,
          },
        },
      });
    }
    await expect(services.connections.getCredential("slack")).resolves.toBeUndefined();
    await expect(services.connections.getCredential("slackbot")).resolves.toBeUndefined();
    await expect(services.clientConfigs.getConfig("slack")).resolves.toMatchObject({
      clientId: "shared-client",
      clientSecret: "shared-secret",
    });
    await expect(
      services.flow.startAuthorization({
        service: "slackbot",
        clientConfig: { clientId: "bot-client", clientSecret: "bot-secret" },
      }),
    ).rejects.toMatchObject({ code: "oauth_custom_app_not_allowed" });
  });

  it("rejects expired OAuth authorization states", async () => {
    const services = createServices([oauthProvider], { stateMaxAgeMs: 1 });
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const started = await services.flow.startAuthorization({ service: "example" });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.002Z"));

    await expect(services.flow.completeAuthorization({ state: started.state, code: "code" })).rejects.toMatchObject({
      code: "invalid_oauth_state",
      message: "OAuth state is missing or expired.",
    });
  });

  it("removes expired OAuth authorization states before starting a new flow", async () => {
    const services = createServices([oauthProvider], { stateMaxAgeMs: 1_000 });
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:01.001Z"));
    await services.states.set({
      service: "example",
      retirementGeneration: "expired-state-generation",
      state: "expired",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await services.states.set({
      service: "example",
      retirementGeneration: "expired-state-generation",
      state: "current",
      createdAt: "2026-01-01T00:00:00.001Z",
    });

    await services.flow.startAuthorization({ service: "example" });

    await expect(services.states.take("expired")).resolves.toBeUndefined();
    await expect(services.states.take("current")).resolves.toMatchObject({ state: "current" });
  });

  it("rejects malformed OAuth authorization state timestamps", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    await services.states.set({
      service: "example",
      retirementGeneration: "expired-state-generation",
      state: "bad-created-at",
      createdAt: "not-a-date",
    });

    await expect(services.flow.completeAuthorization({ state: "bad-created-at", code: "code" })).rejects.toMatchObject({
      code: "invalid_oauth_state",
      message: "OAuth state is missing or expired.",
    });
  });

  it("rejects oversized OAuth token responses", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(1024 * 1024 + 1))),
    );

    const started = await services.flow.startAuthorization({ service: "example" });
    await expect(services.flow.completeAuthorization({ state: started.state, code: "code" })).rejects.toThrow(
      "OAuth token response exceeds 1048576 bytes",
    );
  });

  // The state is the one value that identifies the callback which completed
  // this consent, and it is the reason the field can be trusted: it is minted
  // here, not accepted from a provider or a validator. Asserting it equals
  // `started.state` rather than merely "is a string" is the point — a random
  // id would satisfy the weaker check and tie the credential to nothing.
  it("binds a completed credential to the callback that authorized it", async () => {
    const services = createServices([pkceOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "pkce",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" })),
    );

    const started = await services.flow.startAuthorization({ service: "pkce" });
    await services.flow.completeAuthorization({ state: started.state, code: "code" });

    await expect(services.connections.getCredential("pkce")).resolves.toMatchObject({
      authType: "oauth2",
      metadata: { oauthAuthorizationId: started.state },
    });
    // And it reaches the public summary, which is where a caller reads it.
    await expect(services.connections.getConnectionSummary("pkce")).resolves.toMatchObject({
      oauthAuthorizationId: started.state,
    });
  });

  it("stores secret OAuth client config fields in completed credential metadata", async () => {
    const services = createServices([pkceOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "pkce",
      clientId: "client-id",
      clientSecret: "client-secret",
      secretExtra: {
        appBearerToken: " app-token ",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" })),
    );

    const started = await services.flow.startAuthorization({ service: "pkce" });
    await services.flow.completeAuthorization({ state: started.state, code: "code" });

    await expect(services.connections.getCredential("pkce")).resolves.toMatchObject({
      authType: "oauth2",
      metadata: {
        oauthClientSecretExtra: {
          appBearerToken: "app-token",
        },
      },
    });
  });

  it("adds PKCE challenge and verifier for providers that require it", async () => {
    const services = createServices([pkceOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "pkce",
      clientId: "client:id",
      clientSecret: "client:secret",
    });
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ access_token: "access-token", token_type: "Bearer" }),
    );
    vi.stubGlobal("fetch", fetcher);

    const started = await services.flow.startAuthorization({ service: "pkce" });
    const authorizationUrl = new URL(started.authorizationUrl);

    expect(authorizationUrl.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    await services.flow.completeAuthorization({ state: started.state, code: "code" });

    const tokenRequest = fetcher.mock.calls[0]?.[1] as RequestInit | undefined;
    const tokenBody = tokenRequest?.body;
    expect(tokenRequest?.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("client%3Aid:client%3Asecret").toString("base64")}`,
    });
    expect(tokenBody).toBeInstanceOf(URLSearchParams);
    expect((tokenBody as URLSearchParams).get("code_verifier")).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("forwards allowlisted callback parameters and stores refresh parameters", async () => {
    const services = createServices([callbackParameterOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "callback_parameter",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ access_token: "access-token", refresh_token: "refresh-token", token_type: "Bearer" }),
    );
    vi.stubGlobal("fetch", fetcher);

    const started = await services.flow.startAuthorization({ service: "callback_parameter" });
    await services.flow.completeAuthorization({
      state: started.state,
      code: "code",
      callbackParameters: { employer: "employer-id", untrusted: "ignored" },
    });

    const tokenBody = fetcher.mock.calls[0]?.[1]?.body;
    expect(tokenBody).toBeInstanceOf(URLSearchParams);
    expect(String(tokenBody)).toContain("employer=employer-id");
    expect(String(tokenBody)).not.toContain("untrusted");
    await expect(services.connections.getCredential("callback_parameter")).resolves.toMatchObject({
      providerSecret: { oauthRefreshParameters: { employer: "employer-id" } },
    });
  });

  it("accepts token responses that use token instead of access_token", async () => {
    const services = createServices([oauthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        tenant: "default",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ token: "intercom-token" })),
    );

    const started = await services.flow.startAuthorization({ service: "example", connectionName: "work" });
    await expect(services.flow.completeAuthorization({ state: started.state, code: "code" })).resolves.toEqual({
      service: "example",
      connected: true,
    });

    await expect(services.connections.getCredential("example", "work")).resolves.toMatchObject({
      authType: "oauth2",
      accessToken: "intercom-token",
    });
  });

  it("supports provider-specific authorization and token request shapes", async () => {
    const services = createServices([customOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "custom_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({
        code: 0,
        data: {
          access_token: "custom-access-token",
          accessToken: "camel-access-token",
          refresh_token: "custom-refresh-token",
          refreshToken: "camel-refresh-token",
          idToken: "id-token",
          token_type: "Bearer",
          posthog_base_url: "https://eu.posthog.com",
        },
      }),
    );
    vi.stubGlobal("fetch", fetcher);

    const started = await services.flow.startAuthorization({ service: "custom_oauth" });
    const authorizationUrl = new URL(started.authorizationUrl);

    expect(authorizationUrl.toString()).toContain("https://example.com/common/authorize");
    expect(authorizationUrl.searchParams.get("app_id")).toBe("client-id");
    expect(authorizationUrl.searchParams.has("client_id")).toBe(false);
    expect(authorizationUrl.searchParams.has("response_type")).toBe(false);
    expect(authorizationUrl.searchParams.get("scope")).toBe("read,write");

    await services.flow.completeAuthorization({ state: started.state, code: "code" });
    const tokenRequest = fetcher.mock.calls[0];
    expect(tokenRequest?.[0]).toBe("https://example.com/common/token");
    expect(JSON.parse(String(tokenRequest?.[1]?.body))).toEqual({
      app_id: "client-id",
      auth_code: "code",
      secret: "client-secret",
      state: started.state,
    });
    await expect(services.connections.getCredential("custom_oauth")).resolves.toMatchObject({
      authType: "oauth2",
      accessToken: "custom-access-token",
      refreshToken: "custom-refresh-token",
      metadata: {
        oauthClientExtra: {
          tenant: "common",
        },
        posthog_base_url: "https://eu.posthog.com",
      },
    });
    const credential = await services.connections.getCredential("custom_oauth");
    expect(credential?.authType).toBe("oauth2");
    if (credential?.authType === "oauth2") {
      expect(credential.metadata).not.toHaveProperty("access_token");
      expect(credential.metadata).not.toHaveProperty("accessToken");
      expect(credential.metadata).not.toHaveProperty("refresh_token");
      expect(credential.metadata).not.toHaveProperty("refreshToken");
      expect(credential.metadata).not.toHaveProperty("idToken");
    }
  });

  it("supports raw base URL placeholders in provider OAuth endpoints", async () => {
    const services = createServices([baseUrlOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "base_url_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        baseUrl: "https://tenant.example.com/",
        tenant: "tenant/a",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" })),
    );

    const started = await services.flow.startAuthorization({ service: "base_url_oauth" });
    expect(new URL(started.authorizationUrl).toString()).toContain(
      "https://tenant.example.com/oauth/tenant%2Fa/authorize",
    );

    await services.flow.completeAuthorization({ state: started.state, code: "code" });
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("https://tenant.example.com/oauth/tenant%2Fa/token");
  });

  it("passes the matching PKCE verifier to a custom token exchange", async () => {
    let verifier: string | undefined;
    const services = createServices([pkceOAuthProvider], {
      oauthRuntime: {
        async exchangeCode(input) {
          verifier = input.codeVerifier;
          return { accessToken: "custom-token", tokenType: "Bearer", metadata: {} };
        },
      },
    });
    await services.clientConfigs.upsertConfig({ service: "pkce", clientId: "client-id", clientSecret: "secret" });
    const started = await services.flow.startAuthorization({ service: "pkce" });
    await services.flow.completeAuthorization({ state: started.state, code: "authorization-code" });
    expect(verifier).toBeDefined();
    expect(createHash("sha256").update(verifier!).digest("base64url")).toBe(
      new URL(started.authorizationUrl).searchParams.get("code_challenge"),
    );
  });

  it("stores the token returned by a provider OAuth runtime", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
    let callbackParameters: Record<string, string> | undefined;
    let callbackQuery: string | undefined;
    let callbackState: string | undefined;
    const services = createServices([oauthProvider], {
      oauthRuntime: {
        async exchangeCode(input) {
          callbackParameters = input.callbackParameters;
          callbackQuery = input.callbackQuery;
          callbackState = input.state;
          return {
            accessToken: "provider-access-token",
            refreshToken: "provider-access-token",
            tokenType: "Bearer",
            expiresAt: "2026-10-30T00:00:00.000Z",
            providerSecret: { inventory: "provider-owned" },
            metadata: { permissions: "read,write" },
          };
        },
      },
    });
    await services.clientConfigs.upsertConfig({
      service: "example",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: { tenant: "tenant" },
    });

    const started = await services.flow.startAuthorization({ service: "example" });
    await services.flow.completeAuthorization({
      state: started.state,
      code: "authorization-code",
      callbackParameters: { shop_id: "42" },
      callbackQuery: "?shop_id=41&shop_id=42&hmac=signature",
    });

    await expect(services.connections.getCredential("example")).resolves.toMatchObject({
      authType: "oauth2",
      accessToken: "provider-access-token",
      refreshToken: "provider-access-token",
      expiresAt: "2026-10-30T00:00:00.000Z",
      providerSecret: { inventory: "provider-owned" },
      metadata: { permissions: "read,write" },
    });
    expect(callbackParameters).toEqual({ shop_id: "42" });
    expect(callbackQuery).toBe("?shop_id=41&shop_id=42&hmac=signature");
    expect(callbackState).toBe(started.state);
  });

  it("rejects OAuth endpoint config values that resolve to local network targets", async () => {
    const services = createServices([baseUrlOAuthProvider]);
    await services.clientConfigs.upsertConfig({
      service: "base_url_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
      extra: {
        baseUrl: "http://127.0.0.1:8080",
        tenant: "tenant",
      },
    });

    await expect(services.flow.startAuthorization({ service: "base_url_oauth" })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "invalid_input" &&
        error.message === "OAuth endpoint URL must not target private or reserved IP addresses",
    );
  });
});

interface CreateServicesOptions {
  validators?: CredentialValidators;
  stateMaxAgeMs?: number;
  linkReturnOrigins?: readonly string[];
  allowedCustomOAuth?: string[];
  secretCodec?: ISecretCodec;
  oauthRuntime?: ProviderOAuthRuntime;
  database?: SqliteRuntimeDatabase;
}

function createServices(
  providers: ProviderDefinition[],
  options: CreateServicesOptions = {},
): {
  clientConfigs: OAuthClientConfigService;
  connections: ConnectionService;
  flow: OAuthFlowService;
  states: IOAuthStateStore;
} {
  const requestDatabase = options.database ?? new SqliteRuntimeDatabase(":memory:");
  requestDatabases.push(requestDatabase);
  const catalog = createCatalogStore(providers);
  const providerLoader = new EmptyProviderLoader(options.oauthRuntime, options.validators);
  const connections = new ConnectionService({
    catalog,
    providerLoader,
    store: options.database?.connectionStore ?? new MemoryConnectionStore(),
  });
  const clientConfigs = new OAuthClientConfigService({
    catalog,
    origin: "http://localhost:3000",
    store: new MemoryOAuthClientConfigStore(),
  });

  const states = options.database?.oauthStateStore ?? new MemoryOAuthStateStore();
  return {
    clientConfigs,
    connections,
    flow: new OAuthFlowService({
      clientConfigs,
      connections,
      providerLoader,
      states,
      requests: requestDatabase.connectionRequestStore,
      stateMaxAgeMs: options.stateMaxAgeMs,
      linkReturnOrigins: options.linkReturnOrigins,
      secretCodec: options.secretCodec,
      isCustomClientConfigAllowed: (service) =>
        options.allowedCustomOAuth?.includes("*") || options.allowedCustomOAuth?.includes(service) || false,
    }),
    states,
  };
}

class EmptyProviderLoader implements IProviderLoader {
  private readonly oauthRuntime?: ProviderOAuthRuntime;
  private readonly validators?: CredentialValidators;

  constructor(oauthRuntime?: ProviderOAuthRuntime, validators?: CredentialValidators) {
    this.oauthRuntime = oauthRuntime;
    this.validators = validators;
  }

  async loadActionExecutor(_service: string, _actionId: string): Promise<ActionExecutor | undefined> {
    return undefined;
  }

  async loadProxyExecutor(): Promise<undefined> {
    return undefined;
  }

  async loadCredentialValidators(_service: string): Promise<CredentialValidators | undefined> {
    return this.validators;
  }

  async loadProviderOAuthRuntime(_service: string): Promise<ProviderOAuthRuntime | undefined> {
    return this.oauthRuntime;
  }
}

class MemoryConnectionStore implements IConnectionStore {
  private readonly store = new Map<string, StoredConnection>();

  async get(service: string, connectionName: string): Promise<StoredConnection | undefined> {
    return this.store.get(createConnectionKey(service, connectionName));
  }

  private readonly retirementGenerations = new Map<string, string>();

  async getRetirementGeneration(service: string, connectionName: string): Promise<string> {
    const key = JSON.stringify([service, connectionName]);
    let generation = this.retirementGenerations.get(key);
    if (!generation) {
      generation = crypto.randomUUID();
      this.retirementGenerations.set(key, generation);
    }
    return generation;
  }

  async setIfCurrentGeneration(
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration: string,
  ) {
    if ((await this.getRetirementGeneration(service, connectionName)) !== retirementGeneration) return undefined;
    return this.set(service, connectionName, credential);
  }

  async set(service: string, connectionName: string, credential: ResolvedCredential) {
    const key = createConnectionKey(service, connectionName);
    const connection = {
      id: this.store.get(key)?.id ?? crypto.randomUUID(),
      revision: crypto.randomUUID(),
      service,
      connectionName,
      credential,
    };
    this.store.set(key, connection);
    return connection;
  }

  async updateCredential(input: StoredConnection): Promise<boolean> {
    const key = createConnectionKey(input.service, input.connectionName);
    const current = this.store.get(key);
    if (current?.id !== input.id || current.revision !== input.revision) return false;
    this.store.set(key, { ...input, revision: crypto.randomUUID() });
    return true;
  }

  async delete(service: string, connectionName: string): Promise<void> {
    this.retirementGenerations.set(JSON.stringify([service, connectionName]), crypto.randomUUID());
    this.store.delete(createConnectionKey(service, connectionName));
  }

  async list(): Promise<StoredConnection[]> {
    return [...this.store.values()];
  }
}

function createConnectionKey(service: string, connectionName: string): string {
  return `${service}:${connectionName}`;
}

class MemoryOAuthClientConfigStore implements IOAuthClientConfigStore {
  private readonly configs = new Map<string, OAuthClientConfig>();

  async get(service: string): Promise<OAuthClientConfig | undefined> {
    return this.configs.get(service);
  }

  async set(config: OAuthClientConfig): Promise<void> {
    this.configs.set(config.service, config);
  }

  async delete(service: string): Promise<void> {
    this.configs.delete(service);
  }

  async list(): Promise<OAuthClientConfig[]> {
    return [...this.configs.values()];
  }
}

class MemoryOAuthStateStore implements IOAuthStateStore {
  private readonly states = new Map<string, OAuthAuthorizationState>();

  async deleteCreatedBefore(cutoff: string): Promise<void> {
    for (const [state, value] of this.states) {
      if (value.createdAt < cutoff) this.states.delete(state);
    }
  }

  async set(state: OAuthAuthorizationState): Promise<boolean> {
    if (
      state.linkOnly &&
      !state.cleanupOnly &&
      [...this.states.values()].some(
        (stored) => stored.service === state.service && stored.connectionName === state.connectionName,
      )
    )
      return false;
    this.states.set(state.state, state);
    return true;
  }

  async take(state: string): Promise<OAuthAuthorizationState | undefined> {
    const value = this.states.get(state);
    this.states.delete(state);
    if (value?.linkOnly && state.startsWith("link_")) this.states.set(`cleanup:${state}`, value);
    return value;
  }
}

it.each(["cloud_recording:read:recording", "cloud_recording:read:recording:admin"])(
  "requests Zoom recording access only when explicitly selected: %s",
  async (recordingScope) => {
    const services = createServices([{ ...zoomProvider, actions: [] }]);
    await services.clientConfigs.upsertConfig({ service: "zoom", clientId: "client", clientSecret: "secret" });
    const meeting = await services.flow.startAuthorization({ service: "zoom" });
    const defaultScopes = new URL(meeting.authorizationUrl).searchParams.get("scope")!.split(" ");
    expect(defaultScopes).toContain("meeting:write:meeting");
    expect(defaultScopes.some((scope) => scope.startsWith("cloud_recording:"))).toBe(false);
    await services.clientConfigs.upsertConfig({
      service: "zoom",
      clientId: "client",
      clientSecret: "secret",
      requestedScopes: [...defaultScopes, recordingScope],
    });
    const recording = await services.flow.startAuthorization({ service: "zoom" });
    expect(new URL(recording.authorizationUrl).searchParams.get("scope")!.split(" ")).toEqual([
      ...defaultScopes,
      recordingScope,
    ]);
  },
);

it("starts a Zoom identity link with user:read:user alone and refuses a content scope", async () => {
  const services = createServices([{ ...zoomProvider, actions: [] }], {
    secretCodec: new AesGcmSecretCodec("zoom-link-test-key"),
    database: new SqliteRuntimeDatabase(":memory:"),
    linkReturnOrigins: ["https://gateway.example"],
  });
  const clientConfig = { clientId: "zoom-app", clientSecret: "zoom-secret", extra: {}, secretExtra: {} };
  await services.connections.setOAuthCredential(
    "zoom",
    {
      authType: "oauth2",
      accessToken: "installed-token",
      tokenType: "Bearer",
      profile: { accountId: "KDcuGIm1QgePTO8WbOqwIQ", displayName: "Installer", grantedScopes: [] },
      metadata: { oauthClientId: "zoom-app", oauthClientConfig: clientConfig },
    },
    "zoom_installed",
  );
  await services.clientConfigs.upsertConfig({ service: "zoom", clientId: "zoom-app", clientSecret: "zoom-secret" });
  const linkOnly = {
    clientFromConnection: "zoom_installed",
    connectionAlias: "selected",
    connectionVersionId: "accepted-version",
    requestedScopes: ["user:read:user"],
    returnUri: "https://gateway.example/links/zoom/callback",
    returnState: "signed-gateway-state",
  };

  await expect(
    services.flow.startAuthorization({
      service: "zoom",
      connectionName: "link_content",
      linkOnly: { ...linkOnly, requestedScopes: ["meeting:read:summary"] },
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const started = await services.flow.startAuthorization({ service: "zoom", connectionName: "link_zoom", linkOnly });
  const url = new URL(started.authorizationUrl);
  expect(url.origin + url.pathname).toBe("https://zoom.us/oauth/authorize");
  expect(url.searchParams.get("client_id")).toBe("zoom-app");
  expect(url.searchParams.get("scope")).toBe("user:read:user");
});

it("starts a Microsoft Teams identity link with User.Read alone and refuses a content scope", async () => {
  const services = createServices([{ ...microsoftTeamsProvider, actions: [] }], {
    secretCodec: new AesGcmSecretCodec("teams-link-test-key"),
    database: new SqliteRuntimeDatabase(":memory:"),
    linkReturnOrigins: ["https://gateway.example"],
  });
  const clientConfig = {
    clientId: "teams-app",
    clientSecret: "teams-secret",
    extra: { tenant: "organizations" },
    secretExtra: {},
  };
  await services.connections.setOAuthCredential(
    "microsoft_teams",
    {
      authType: "oauth2",
      accessToken: "installed-token",
      tokenType: "Bearer",
      profile: { accountId: "0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7", displayName: "Installer", grantedScopes: [] },
      metadata: { oauthClientId: "teams-app", oauthClientConfig: clientConfig },
    },
    "teams_installed",
  );
  await services.clientConfigs.upsertConfig({
    service: "microsoft_teams",
    clientId: "teams-app",
    clientSecret: "teams-secret",
    extra: { tenant: "organizations" },
  });
  const linkOnly = {
    clientFromConnection: "teams_installed",
    connectionAlias: "selected",
    connectionVersionId: "accepted-version",
    requestedScopes: ["User.Read"],
    returnUri: "https://gateway.example/links/microsoft_teams/callback",
    returnState: "signed-gateway-state",
  };

  await expect(
    services.flow.startAuthorization({
      service: "microsoft_teams",
      connectionName: "link_content",
      linkOnly: { ...linkOnly, requestedScopes: ["Calendars.Read"] },
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    services.flow.startAuthorization({
      service: "microsoft_teams",
      connectionName: "link_with_content",
      linkOnly: { ...linkOnly, requestedScopes: ["User.Read", "offline_access"] },
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const started = await services.flow.startAuthorization({
    service: "microsoft_teams",
    connectionName: "link_teams",
    linkOnly,
  });
  const url = new URL(started.authorizationUrl);
  expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
  expect(url.searchParams.get("client_id")).toBe("teams-app");
  expect(url.searchParams.get("scope")).toBe("User.Read");
});

// Authored runtime fixture: validates the link transport, not live SaaS consent.
it("reuses the installed app for identity-only consent and leaves the source binding intact", async () => {
  const provider: ProviderDefinition = {
    ...oauthProvider,
    auth: [
      {
        type: "oauth2",
        authorizationUrl: "https://example.com/authorize",
        tokenUrl: "https://example.com/token",
        scopes: ["content"],
        identityScopes: ["identity"],
        identityAuthorizationUrl: "https://example.com/identity/authorize",
        identityTokenUrl: "https://example.com/identity/token",
        tokenEndpointAuthMethod: "client_secret_post",
      },
    ],
  };
  const services = createServices([provider], {
    secretCodec: new AesGcmSecretCodec("link-test-key"),
    database: new SqliteRuntimeDatabase(":memory:"),
    linkReturnOrigins: ["https://gateway.example"],
  });
  await services.connections.setOAuthCredential(
    "example",
    {
      authType: "oauth2",
      accessToken: "installed-token",
      tokenType: "Bearer",
      profile: { accountId: "installer", displayName: "Installer", grantedScopes: ["content"] },
      metadata: {
        oauthClientId: "accepted-app",
        oauthClientConfig: { clientId: "accepted-app", clientSecret: "app-secret", extra: {}, secretExtra: {} },
      },
    },
    "binding_accepted",
  );
  await services.clientConfigs.upsertConfig({
    service: "example",
    clientId: "accepted-app",
    clientSecret: "app-secret",
  });
  const linkOnly = {
    clientFromConnection: "binding_accepted",
    connectionAlias: "selected",
    connectionVersionId: "accepted-version",
    requestedScopes: ["identity"],
    returnUri: "https://gateway.example/links/example/callback",
    returnState: "signed-gateway-state",
  };
  const starts = await Promise.allSettled(
    [0, 1].map(() =>
      services.flow.startAuthorization({
        service: "example",
        connectionName: "link_once",
        linkOnly,
      }),
    ),
  );
  expect(starts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(starts.filter((result) => result.status === "rejected")).toHaveLength(1);
  const started = (
    starts.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<
      Awaited<ReturnType<OAuthFlowService["startAuthorization"]>>
    >
  ).value;
  await expect(
    services.flow.startAuthorization({ service: "example", connectionName: "link_once" }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    services.flow.startConnectionRequest({ service: "example", connectionName: "link_once", owner: "tester" }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const ordinaryRequest = await services.flow.startConnectionRequest({
    service: "example",
    connectionName: "link_requested",
    owner: "tester",
  });
  expect(new URL(ordinaryRequest.authorizationUrl).pathname).toBe("/authorize");
  expect(new URL(ordinaryRequest.authorizationUrl).searchParams.get("scope")).toBe("content");
  await expect(
    services.flow.startAuthorization({ service: "example", connectionName: "link_requested", linkOnly }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await services.flow.rejectAuthorization(ordinaryRequest.stateHandle, false);
  const url = new URL(started.authorizationUrl);
  expect(url.pathname).toBe("/identity/authorize");
  expect(url.searchParams.get("client_id")).toBe("accepted-app");
  expect(url.searchParams.get("scope")).toBe("identity");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, init) => {
      expect(String(input)).toBe(
        (init!.body as URLSearchParams).get("code") === "normal-code"
          ? "https://example.com/token"
          : "https://example.com/identity/token",
      );
      return Response.json({ access_token: "temporary-token", token_type: "Bearer" });
    }),
  );
  // Pause after take() and before the cleanup write. The same SQL state row
  // must still reserve this alias while the real token exchange is in flight.
  let arrived!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const set = services.states.set.bind(services.states);
  const paused = vi.spyOn(services.states, "set").mockImplementation(async (state) => {
    if (state.cleanupOnly) {
      arrived();
      await gate;
    }
    return set(state);
  });
  const completing = services.flow.completeAuthorization({ state: started.state, code: "provider-code" });
  await waiting;
  try {
    await expect(
      services.flow.startAuthorization({ service: "example", connectionName: "link_once", linkOnly }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  } finally {
    release();
  }
  const completed = await completing;
  paused.mockRestore();
  const returned = new URL(completed.returnUri!);
  expect(returned.searchParams.get("state")).toBe("signed-gateway-state");
  expect(returned.searchParams.get("code")).toBe(started.state);
  expect((await services.connections.getCredential("example", "binding_accepted"))?.authType).toBe("oauth2");
  expect(await services.connections.getConnectionSummary("example", "link_once")).toMatchObject({
    oauthAuthorizationId: started.state,
    linkOnly: { clientFromConnection: "binding_accepted", connectionVersionId: "accepted-version" },
  });
  await expect(
    services.flow.startAuthorization({
      service: "example",
      connectionName: "link_from_temporary",
      linkOnly: { ...linkOnly, clientFromConnection: "link_once" },
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await services.connections.disconnect("example", "link_once");
  expect((await services.connections.listManagedConnections()).map((row) => row.connectionName)).toEqual([
    "binding_accepted",
  ]);
  await expect(services.flow.completeAuthorization({ state: started.state, code: "replay" })).rejects.toMatchObject({
    code: "invalid_oauth_state",
  });
  // A normal user may keep an alias named link_* when no identity state owns it.
  const normal = await services.flow.startAuthorization({ service: "example", connectionName: "link_normal" });
  await services.flow.completeAuthorization({ state: normal.state, code: "normal-code" });
  expect((await services.connections.getCredential("example", "link_normal"))?.authType).toBe("oauth2");
  for (const reason of ["access_denied", "server_error", "temporarily_unavailable"]) {
    const pending = await services.flow.startAuthorization({
      service: "example",
      connectionName: `link_${reason}`,
      linkOnly,
    });
    const uri = await services.flow.rejectAuthorization(pending.state, reason === "access_denied", reason);
    expect(new URL(uri!).searchParams.get("error")).toBe(reason);
  }
  const expired = await services.flow.startAuthorization({
    service: "example",
    connectionName: "link_expired",
    linkOnly,
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
  try {
    await expect(
      services.flow.completeAuthorization({ state: expired.state, code: "expired-code" }),
    ).rejects.toMatchObject({ code: "expired", returnUri: expect.stringContaining("error=expired") });
  } finally {
    clock.mockRestore();
  }
  expect(await services.connections.hasStoredConnection("example", "link_expired")).toBe(false);
  expect(await services.states.take(`cleanup:${expired.state}`)).toBeUndefined();
  // An ordinary popup that already consumed its state cannot publish over
  // an identity reservation created while the token response was in flight.
  const popup = await services.flow.startAuthorization({ service: "example", connectionName: "link_publish" });
  let tokenArrived!: () => void;
  let sendToken!: () => void;
  const tokenWaiting = new Promise<void>((resolve) => {
    tokenArrived = resolve;
  });
  const tokenGate = new Promise<void>((resolve) => {
    sendToken = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      tokenArrived();
      await tokenGate;
      return Response.json({ access_token: "ordinary-token", token_type: "Bearer" });
    }),
  );
  const popupCompletion = services.flow.completeAuthorization({ state: popup.state, code: "ordinary-code" });
  await tokenWaiting;
  const reserved = await services.flow.startAuthorization({
    service: "example",
    connectionName: "link_publish",
    linkOnly,
  });
  sendToken();
  await expect(popupCompletion).rejects.toMatchObject({ code: "connection_reserved" });
  expect(await services.states.take(reserved.state)).toMatchObject({ state: reserved.state });
  const stale = await services.flow.startAuthorization({ service: "example", connectionName: "link_stale", linkOnly });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      await services.connections.disconnect("example", "link_stale");
      await services.connections.setOAuthCredential(
        "example",
        {
          authType: "oauth2",
          accessToken: "replacement",
          tokenType: "Bearer",
          profile: { accountId: "replacement", displayName: "Replacement", grantedScopes: [] },
          metadata: {},
        },
        "link_stale",
      );
      return Response.json({ access_token: "stale-token", token_type: "Bearer" });
    }),
  );
  await expect(services.flow.completeAuthorization({ state: stale.state, code: "stale-code" })).rejects.toMatchObject({
    code: "provider_error",
    returnUri: expect.stringContaining("error=provider_error"),
  });
  expect(await services.connections.getCredential("example", "link_stale")).toMatchObject({
    accessToken: "replacement",
  });
  for (const patch of [
    { requestedScopes: ["content"] },
    { returnUri: "https://elsewhere.example/links/example/callback" },
  ]) {
    await expect(
      services.flow.startAuthorization({
        service: "example",
        connectionName: "link_refused",
        linkOnly: { ...linkOnly, ...patch },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  }
});
