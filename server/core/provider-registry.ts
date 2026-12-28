import type {
  ProviderAdapter,
  ProviderRegistration,
  ProviderRuntime,
} from "./provider-adapter";
import type { ProviderCapabilityManifest } from "./provider-capabilities";
import type { SessionIdentity } from "./session-registry";

export class ProviderRegistryError extends Error {}

interface RegisteredProvider extends ProviderRegistration {
  providerId: string;
}

export class ProviderAdapterRegistry {
  private readonly providers = new Map<string, RegisteredProvider>();

  constructor(readonly defaultProviderId: string) {
    if (!defaultProviderId.trim()) {
      throw new ProviderRegistryError("Default provider ID must not be empty");
    }
  }

  register(registration: ProviderRegistration): () => void {
    const providerId = registration.adapter.manifest.providerId;
    if (this.providers.has(providerId)) {
      throw new ProviderRegistryError(
        `Provider ${providerId} is already registered`,
      );
    }
    const registered: RegisteredProvider = { providerId, ...registration };
    this.providers.set(providerId, registered);
    return () => {
      if (this.providers.get(providerId) === registered) {
        this.providers.delete(providerId);
      }
    };
  }

  resolve(providerId?: string | null): RegisteredProvider {
    const resolvedId = providerId?.trim() || this.defaultProviderId;
    const provider = this.providers.get(resolvedId);
    if (!provider) {
      throw new ProviderRegistryError(`Provider ${resolvedId} is not registered`);
    }
    return provider;
  }

  adapter(providerId: string): ProviderAdapter {
    return this.resolve(providerId).adapter;
  }

  runtime(providerId: string): ProviderRuntime {
    return this.resolve(providerId).runtime;
  }

  adapterForSession(identity: SessionIdentity): ProviderAdapter {
    return this.adapter(identity.provider);
  }

  runtimeForSession(identity: SessionIdentity): ProviderRuntime {
    return this.runtime(identity.provider);
  }

  configureEndpoint(providerId: string, endpoint: unknown): boolean {
    const runtime = this.runtime(providerId);
    return runtime.configureEndpoint?.(endpoint) === true;
  }

  entries(): RegisteredProvider[] {
    return [...this.providers.values()];
  }

  manifests(): ProviderCapabilityManifest[] {
    return this.entries().map(({ adapter }) => adapter.manifest);
  }

  close(): void {
    for (const provider of this.providers.values()) {
      provider.runtime.close();
    }
  }

  get size(): number {
    return this.providers.size;
  }
}
