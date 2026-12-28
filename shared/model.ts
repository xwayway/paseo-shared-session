import { z } from "zod";
import {
  PROVIDER_CAPABILITY_IDS,
  PROVIDER_CAPABILITY_PROTOCOL_VERSION,
  SESSION_SHARING_MODES,
} from "./provider-capabilities";

export const daemonStateSchema = z.enum([
  "unknown",
  "stopped",
  "starting",
  "running",
  "error",
]);

export const threadImportStateSchema = z.enum([
  "unmirrored",
  "importing",
  "mirrored",
  "failed",
]);

export const codexDiscoveryStateSchema = z.enum([
  "checking",
  "ready",
  "needs-consent",
  "needs-path",
  "conflict",
  "unavailable",
]);

export const codexDiscoveryStatusSchema = z.object({
  state: codexDiscoveryStateSchema,
  ready: z.boolean(),
  commandPath: z.string().nullable(),
  targetPath: z.string().nullable(),
  shimPath: z.string().nullable(),
  managed: z.boolean(),
  error: z.string().nullable(),
});

export const providerCapabilitySchema = z.enum(PROVIDER_CAPABILITY_IDS);

export const providerCapabilityManifestSchema = z.object({
  protocolVersion: z.literal(PROVIDER_CAPABILITY_PROTOCOL_VERSION),
  providerId: z.string(),
  displayName: z.string(),
  sharingMode: z.enum(SESSION_SHARING_MODES),
  capabilities: z.array(providerCapabilitySchema),
});

export const providerRuntimeConnectionStateSchema = z.enum([
  "disconnected",
  "connecting",
  "initializing",
  "connected",
  "closed",
]);

export const providerRuntimeStatusSchema = z.object({
  state: providerRuntimeConnectionStateSchema,
  endpoint: z.string().nullable(),
  error: z.string().nullable(),
});

export const runtimeClientSchema = z.object({
  clientId: z.string(),
  adapterId: z.string().nullable(),
  name: z.string().nullable(),
  title: z.string().nullable(),
  version: z.string().nullable(),
  initialized: z.boolean(),
  sessionCount: z.number().int().nonnegative(),
});

export const runtimeSessionSchema = z.object({
  key: z.string(),
  nativeId: z.string(),
  scope: z.string().nullable(),
});

export const runtimeLeaseSchema = z.object({
  key: z.string(),
  ownerId: z.string().nullable(),
  subscriberIds: z.array(z.string()),
  phase: z.enum(["held", "releasing"]),
});

export const providerRuntimeDiagnosticsSchema = z.object({
  providerId: z.string(),
  displayName: z.string(),
  protocolVersion: z.literal(PROVIDER_CAPABILITY_PROTOCOL_VERSION),
  sharingMode: z.enum(SESSION_SHARING_MODES),
  capabilities: z.array(providerCapabilitySchema),
  runtime: providerRuntimeStatusSchema,
  clients: z.array(runtimeClientSchema),
  sessions: z.array(runtimeSessionSchema),
  leases: z.array(runtimeLeaseSchema),
});

export const daemonStatusSchema = z.object({
  state: daemonStateSchema,
  socketPath: z.string(),
  codexHome: z.string(),
  codexVersion: z.string().nullable(),
  serverVersion: z.string().nullable(),
  error: z.string().nullable(),
  checkedAt: z.string().nullable(),
});

export const mirroredThreadSchema = z.object({
  threadId: z.string(),
  title: z.string(),
  cwd: z.string(),
  updatedAt: z.string(),
  state: threadImportStateSchema,
  agentId: z.string().nullable(),
  error: z.string().nullable(),
});

export const snapshotSchema = z.object({
  enabled: z.boolean(),
  autoMirrorDesktopThreads: z.boolean(),
  daemon: daemonStatusSchema,
  runtimeReady: z.boolean(),
  runtimeError: z.string().nullable(),
  codexDiscovery: codexDiscoveryStatusSchema,
  providerRefreshError: z.string().nullable(),
  providers: z.array(providerCapabilityManifestSchema),
  providerDiagnostics: z.array(providerRuntimeDiagnosticsSchema),
  diagnosticsError: z.string().nullable(),
  diagnosticsCheckedAt: z.string().nullable(),
  brokerReady: z.boolean(),
  brokerUrl: z.string().nullable(),
  brokerExternal: z.boolean(),
  connectedClients: z.number().int().nonnegative(),
  settingsError: z.string().nullable(),
  lastScanAt: z.string().nullable(),
  lastScanError: z.string().nullable(),
  scanning: z.boolean(),
  threads: z.array(mirroredThreadSchema),
});

export type DaemonStatus = z.infer<typeof daemonStatusSchema>;
export type CodexDiscoveryStatus = z.infer<typeof codexDiscoveryStatusSchema>;
export type ProviderCapabilityManifest = z.infer<
  typeof providerCapabilityManifestSchema
>;
export type ProviderRuntimeDiagnostics = z.infer<
  typeof providerRuntimeDiagnosticsSchema
>;
export type MirroredThread = z.infer<typeof mirroredThreadSchema>;
export type SharedSessionSnapshot = z.infer<typeof snapshotSchema>;
