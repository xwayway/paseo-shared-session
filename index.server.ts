import type {
  PluginServerContext,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import {
  checkCodexDiscoveryRpc,
  getSnapshotRpc,
  scanNowRpc,
  startDaemonRpc,
} from "./shared/rpc";
import { sharedSessionSettings } from "./shared/settings";
import { SharedSessionService } from "./server/adapters/codex/service";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(sharedSessionSettings);
  const service = new SharedSessionService();
  const applySettings = (state: PluginSettingsState<typeof sharedSessionSettings.schema>) => {
    if (state.status === "ready") {
      service.applySettings(state.values);
    } else {
      service.applySettings(
        sharedSessionSettings.schema.parse({}),
        state.error,
      );
    }
  };

  const settingsCleanup = settings.subscribe((state) => {
    applySettings(state);
  });
  void settings.read().then(applySettings).catch((error: unknown) => {
    service.applySettings(
      sharedSessionSettings.schema.parse({}),
      error instanceof Error ? error.message : String(error),
    );
  });

  server.addHook("agent.open.before", async (payload, context) => {
    service.setPaseo(context.paseo);
    if (payload.request.provider !== "codex") return;
    const wrap = await service.launchWrap();
    if (!wrap) return;
    return { ...payload.request, wrap };
  });

  server.addHook("agent.create.after", async (_payload, context) => {
    service.setPaseo(context.paseo);
  });

  server.addHook("agent.turn.after", async (_payload, context) => {
    service.setPaseo(context.paseo);
  });

  server.handle(getSnapshotRpc, async (_input, context) => {
    service.setPaseo(context.paseo);
    return service.getSnapshotWithDiagnostics();
  });

  server.handle(scanNowRpc, async (_input, context) => {
    service.setPaseo(context.paseo);
    await service.scanNow();
    await service.refreshRuntimeDiagnostics();
    return service.getSnapshot();
  });

  server.handle(startDaemonRpc, async (_input, context) => {
    service.setPaseo(context.paseo);
    await service.startDaemonNow();
    await service.refreshRuntimeDiagnostics();
    return service.getSnapshot();
  });

  server.handle(checkCodexDiscoveryRpc, async (_input, context) => {
    service.setPaseo(context.paseo);
    await service.checkCodexDiscoveryNow();
    await service.refreshRuntimeDiagnostics();
    return service.getSnapshot();
  });

  return () => {
    settingsCleanup();
    service.dispose();
  };
}
