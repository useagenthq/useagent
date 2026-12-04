import {
  COMPUTER_PROVIDER_CONNECTION_PROVIDERS,
  PROVIDER_CONNECTION_AUTH_METHODS,
  PROVIDER_CONNECTION_PROVIDERS,
  type ProviderConnectionAuthMethod,
  type ProviderConnectionProvider,
} from "@useagent/agent-client/provider-connections";

const computerProviders: readonly string[] = COMPUTER_PROVIDER_CONNECTION_PROVIDERS;

/** Lists what GET / would show this caller after applying its provider offer policy. */
export function acceptedProviderConnectionProviders(input: {
  operator: boolean;
  offered: (provider: ProviderConnectionProvider) => boolean;
}): ProviderConnectionProvider[] {
  return PROVIDER_CONNECTION_PROVIDERS.filter(
    (provider) =>
      (input.operator || !computerProviders.includes(provider)) &&
      input.offered(provider),
  );
}

/** Only OpenAI has the ChatGPT sign-in. */
export function acceptedAuthMethods(
  provider: ProviderConnectionProvider,
): ProviderConnectionAuthMethod[] {
  return PROVIDER_CONNECTION_AUTH_METHODS.filter(
    (method) => provider === "openai" || method === "api_key",
  );
}
