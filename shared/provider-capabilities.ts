// Cross-boundary provider capability contract shared by adapters, broker, and UI.
export const PROVIDER_CAPABILITY_PROTOCOL_VERSION = 1 as const;

export const PROVIDER_CAPABILITY_IDS = [
  "session.live.attach",
  "session.read.observe",
  "session.input.send",
  "session.input.steer",
  "session.permission.respond",
  "session.rename",
  "session.fork",
  "session.resume",
  "session.list",
  "session.history.read",
  "session.handoff.controlled",
] as const;

export type ProviderCapability = (typeof PROVIDER_CAPABILITY_IDS)[number];

export const SESSION_SHARING_MODES = [
  "live-shared",
  "controlled-handoff",
  "external-resume-only",
  "mirror-only",
] as const;

export type SessionSharingMode = (typeof SESSION_SHARING_MODES)[number];

export interface ProviderCapabilityManifest {
  protocolVersion: typeof PROVIDER_CAPABILITY_PROTOCOL_VERSION;
  providerId: string;
  displayName: string;
  sharingMode: SessionSharingMode;
  capabilities: readonly ProviderCapability[];
}

export interface ProviderCapabilityManifestInput {
  providerId: string;
  displayName: string;
  sharingMode: SessionSharingMode;
  capabilities: readonly ProviderCapability[];
}

const CAPABILITY_SET = new Set<string>(PROVIDER_CAPABILITY_IDS);
const SHARING_MODE_SET = new Set<string>(SESSION_SHARING_MODES);

export class ProviderCapabilityError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new ProviderCapabilityError(
      "invalid_manifest",
      `${label} must not be empty`,
    );
  }
  return normalized;
}

export function defineProviderCapabilityManifest(
  input: ProviderCapabilityManifestInput,
): ProviderCapabilityManifest {
  if (!SHARING_MODE_SET.has(input.sharingMode)) {
    throw new ProviderCapabilityError(
      "invalid_sharing_mode",
      `Unknown session sharing mode: ${String(input.sharingMode)}`,
    );
  }
  const capabilities = [...input.capabilities];
  const seen = new Set<string>();
  for (const capability of capabilities) {
    if (!CAPABILITY_SET.has(capability)) {
      throw new ProviderCapabilityError(
        "unknown_capability",
        `Unknown provider capability: ${String(capability)}`,
      );
    }
    if (seen.has(capability)) {
      throw new ProviderCapabilityError(
        "duplicate_capability",
        `Duplicate provider capability: ${capability}`,
      );
    }
    seen.add(capability);
  }

  const requireCapabilities = (required: readonly ProviderCapability[]) => {
    const missing = required.filter((capability) => !seen.has(capability));
    if (missing.length > 0) {
      throw new ProviderCapabilityError(
        "missing_required_capability",
        `Sharing mode ${input.sharingMode} requires: ${missing.join(", ")}`,
      );
    }
  };

  if (input.sharingMode === "live-shared") {
    requireCapabilities(["session.live.attach", "session.read.observe"]);
  } else if (input.sharingMode === "controlled-handoff") {
    requireCapabilities(["session.handoff.controlled", "session.resume"]);
  } else if (input.sharingMode === "external-resume-only") {
    requireCapabilities(["session.resume"]);
  }

  return Object.freeze({
    protocolVersion: PROVIDER_CAPABILITY_PROTOCOL_VERSION,
    providerId: requiredText(input.providerId, "Provider ID"),
    displayName: requiredText(input.displayName, "Provider display name"),
    sharingMode: input.sharingMode,
    capabilities: Object.freeze(capabilities),
  });
}

export function hasProviderCapability(
  manifest: ProviderCapabilityManifest,
  capability: ProviderCapability,
): boolean {
  return manifest.capabilities.includes(capability);
}

export function assertProviderCapability(
  manifest: ProviderCapabilityManifest,
  capability: ProviderCapability,
): void {
  if (!hasProviderCapability(manifest, capability)) {
    throw new ProviderCapabilityError(
      "unsupported_capability",
      `${manifest.displayName} does not advertise ${capability}`,
    );
  }
}

export function missingProviderCapabilities(
  manifest: ProviderCapabilityManifest,
  required: readonly ProviderCapability[],
): ProviderCapability[] {
  return required.filter((capability) => !hasProviderCapability(manifest, capability));
}
