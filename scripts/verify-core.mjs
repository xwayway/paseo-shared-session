#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-shared-session-core-"));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const modulePath = path.join(tempRoot, "core.mjs");
  await build({
    entryPoints: [path.join(rootDir, "server", "core", "index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: modulePath,
  });
  const core = await import(pathToFileURL(modulePath).href);

  let tick = 100;
  const registry = new core.SessionRegistry(() => {
    tick += 1;
    return tick;
  });
  const codex = {
    provider: "codex",
    nativeId: "shared-native-id",
    scope: "account-a",
  };
  const claude = {
    provider: "claude",
    nativeId: "shared-native-id",
    scope: "account-a",
  };
  const codexRecord = registry.upsert(codex, { revision: 1 });
  const claudeRecord = registry.upsert(claude, { revision: 1 });
  assert(codexRecord.key !== claudeRecord.key, "providers must not share a session key");
  assert(registry.get(codex)?.metadata.revision === 1, "session should be retrievable");
  const originalCreatedAt = codexRecord.createdAt;
  const originalUpdatedAt = codexRecord.updatedAt;
  const updated = registry.upsert(codex, { revision: 2 });
  assert(updated.metadata.revision === 2, "upsert should replace metadata");
  assert(updated.createdAt === originalCreatedAt, "upsert should preserve creation time");
  assert(updated.updatedAt > originalUpdatedAt, "upsert should advance update time");
  assert(registry.size === 2, "provider identities should remain separate");
  assert(registry.delete(codex)?.nativeId === "shared-native-id", "delete should return record");
  assert(registry.get(codex) === null, "deleted session should no longer resolve");
  assert(registry.get(claude) !== null, "deleting one provider must not remove another");

  let presenceTick = 200;
  const presence = new core.ClientPresence(() => {
    presenceTick += 1;
    return presenceTick;
  });
  presence.register("paseo-1", {
    adapterId: "paseo",
    name: "Paseo",
    version: "1",
  });
  presence.register("desktop-1", {
    adapterId: "codex-desktop",
    name: "Codex Desktop",
  });
  assert(presence.size === 2, "all connected clients should be present");
  assert(presence.initializedCount === 0, "new clients should start uninitialized");
  presence.markInitialized("paseo-1");
  presence.markInitialized("paseo-1");
  assert(presence.initializedCount === 1, "initialization must be idempotent");
  presence.attachSession("paseo-1", codexRecord.key);
  presence.attachSession("paseo-1", codexRecord.key);
  assert(
    presence.get("paseo-1")?.sessionKeys.length === 1,
    "session attachment must be idempotent",
  );
  presence.attachSession("desktop-1", codexRecord.key);
  assert(
    presence.sessionClients(codexRecord.key).length === 2,
    "presence should list all clients attached to a session",
  );
  presence.markInitialized("desktop-1");
  assert(presence.initializedCount === 2, "initialized client count should update");
  presence.detachSession("paseo-1", codexRecord.key);
  assert(
    presence.get("paseo-1")?.sessionKeys.length === 0,
    "detach should remove only the selected session",
  );
  const removed = presence.remove("desktop-1");
  assert(removed?.sessionKeys.includes(codexRecord.key), "remove should report detached sessions");
  assert(presence.size === 1, "removed client should disappear from presence");

  const leases = new core.WriterLeaseManager();
  const key = "provider:session";
  const first = leases.attach(key, "client-a");
  assert(first.acquired && first.lease.ownerId === "client-a", "first attach should acquire writer");
  const second = leases.attach(key, "client-b");
  assert(!second.acquired && second.added, "second attach should add a subscriber");
  assert(second.lease.ownerId === "client-a", "first writer should remain lease owner");
  const ownerDetached = leases.detach(key, "client-a");
  assert(ownerDetached?.ownerChanged, "owner detach should hand lease ownership to a subscriber");
  assert(ownerDetached.lease.ownerId === "client-b", "remaining subscriber should become owner");
  assert(!ownerDetached.empty, "lease should remain active while a subscriber exists");
  leases.attach(key, "client-a");
  const secondDetached = leases.detach(key, "client-b");
  assert(!secondDetached?.empty && secondDetached?.lease.ownerId === "client-a", "owner should move again");
  const empty = leases.detach(key, "client-a");
  assert(empty?.empty, "last subscriber detach should empty the lease");
  const releaseToken = leases.beginRelease(key);
  assert(releaseToken !== null, "empty lease should begin release");
  assert(leases.isReleasing(key), "lease should enter releasing phase");
  let rejectedAttach = false;
  try {
    leases.attach(key, "late-client");
  } catch (error) {
    rejectedAttach = error instanceof core.WriterLeaseError;
  }
  assert(rejectedAttach, "attach during release must be rejected");
  assert(
    leases.completeRelease(key, releaseToken, false) === false,
    "matched release failure should return lease to held phase",
  );
  assert(!leases.isReleasing(key) && leases.get(key)?.ownerId === null, "failed release must be visible");
  const reacquired = leases.attach(key, "client-c");
  assert(!reacquired.acquired && reacquired.lease.ownerId === "client-c", "empty held lease should accept an owner");
  leases.discard(key);
  assert(leases.attach(key, "client-d").acquired, "discarded lease should be acquirable again");

  const manifest = core.defineProviderCapabilityManifest({
    providerId: "example",
    displayName: "Example Agent",
    sharingMode: "live-shared",
    capabilities: [
      "session.live.attach",
      "session.read.observe",
      "session.input.send",
    ],
  });
  assert(
    manifest.protocolVersion === core.PROVIDER_CAPABILITY_PROTOCOL_VERSION,
    "manifest should expose the protocol version",
  );
  assert(manifest.capabilities.includes("session.input.send"), "manifest should retain capabilities");
  assert(Object.isFrozen(manifest.capabilities), "capability lists should be immutable");
  assert(
    core.hasProviderCapability(manifest, "session.live.attach"),
    "capability lookup should succeed for advertised features",
  );
  assert(
    core.missingProviderCapabilities(manifest, [
      "session.live.attach",
      "session.fork",
    ])[0] === "session.fork",
    "missing capabilities should be reported explicitly",
  );
  let capabilityRejected = false;
  try {
    core.assertProviderCapability(manifest, "session.fork");
  } catch (error) {
    capabilityRejected = error instanceof core.ProviderCapabilityError;
  }
  assert(capabilityRejected, "unsupported capabilities must be rejected");
  let missingLiveRejected = false;
  try {
    core.defineProviderCapabilityManifest({
      providerId: "broken",
      displayName: "Broken",
      sharingMode: "live-shared",
      capabilities: ["session.live.attach"],
    });
  } catch (error) {
    missingLiveRejected =
      error instanceof core.ProviderCapabilityError &&
      error.code === "missing_required_capability";
  }
  assert(missingLiveRejected, "live-shared must require observe capability");
  let duplicateRejected = false;
  try {
    core.defineProviderCapabilityManifest({
      providerId: "duplicate",
      displayName: "Duplicate",
      sharingMode: "mirror-only",
      capabilities: ["session.list", "session.list"],
    });
  } catch (error) {
    duplicateRejected =
      error instanceof core.ProviderCapabilityError &&
      error.code === "duplicate_capability";
  }
  assert(duplicateRejected, "duplicate capabilities must be rejected");

  process.stdout.write("Provider-neutral core verification passed.\n");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
