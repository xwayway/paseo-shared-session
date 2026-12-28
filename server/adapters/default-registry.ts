import { ProviderAdapterRegistry } from "../core/provider-registry";
import { CodexProviderAdapter } from "./codex/codex-adapter";
import { CodexProviderRuntime } from "./codex/runtime";

export const DEFAULT_PROVIDER_ID = "codex";

export function createDefaultProviderRegistry(): ProviderAdapterRegistry {
  const registry = new ProviderAdapterRegistry(DEFAULT_PROVIDER_ID);
  registry.register({
    adapter: new CodexProviderAdapter(),
    runtime: new CodexProviderRuntime(),
  });
  return registry;
}
