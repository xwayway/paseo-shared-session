#!/usr/bin/env node
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-codex-discovery-"));
const markerName = ".codex.paseo-shared-session.json";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeExecutable(filePath) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function makeHome(root, name) {
  const home = path.join(root, name);
  mkdirSync(home, { recursive: true });
  return home;
}

try {
  const modulePath = path.join(tempRoot, "codex-discovery.mjs");
  const settingsPath = path.join(tempRoot, "settings.mjs");
  await build({
    entryPoints: [
      path.join(rootDir, "server", "adapters", "codex", "discovery.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: modulePath,
  });
  await build({
    entryPoints: [path.join(rootDir, "shared", "settings.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: settingsPath,
  });
  const discovery = await import(pathToFileURL(modulePath).href);
  const settingsModule = await import(pathToFileURL(settingsPath).href);
  const defaultSettings = settingsModule.sharedSessionSettings.schema.parse({});
  assert(
    defaultSettings.codexDesktopConnection === "ask",
    "new installs must ask before creating a discovery link",
  );
  const migrated = await settingsModule.sharedSessionSettings.migrate(
    { enabled: true, codexCommand: "" },
    1,
  );
  assert(
    migrated.codexDesktopConnection === "ask",
    "version 1 settings must migrate to ask without creating a link",
  );

  const target = path.join(tempRoot, "desktop", "codex");
  makeExecutable(target);

  {
    const home = makeHome(tempRoot, "consent-create-cleanup");
    const bin = path.join(home, ".local", "bin");
    const options = { homeDir: home, envPath: bin, platform: "darwin" };
    const before = await discovery.inspectCodexCommandDiscoverable(target, options);
    assert(before.state === "needs-consent", "empty PATH should require consent");
    assert(before.shimPath === path.join(bin, "codex"), "consent should show exact shim path");
    assert(!existsSync(bin), "inspection must not create the user bin directory");

    const connected = await discovery.connectCodexCommand(target, options);
    assert(connected.state === "ready" && connected.ready, "connect should become ready");
    assert(connected.managed, "connect should mark the link as plugin-managed");
    assert(readlinkSync(connected.commandPath) === target, "link should point at the CLI");
    assert(
      JSON.parse(readFileSync(path.join(bin, markerName), "utf8")).targetPath === target,
      "managed marker should record the target",
    );

    assert(await discovery.disconnectManagedCodex(options), "disconnect should remove the managed link");
    assert(!existsSync(path.join(bin, "codex")), "disconnect should remove the link");
    assert(!existsSync(path.join(bin, markerName)), "disconnect should remove the marker");
    assert(
      (await discovery.inspectCodexCommandDiscoverable(target, options)).state ===
        "needs-consent",
      "removed link returns to consent state",
    );
  }

  {
    const home = makeHome(tempRoot, "existing-command");
    const otherBin = path.join(tempRoot, "existing-command-bin");
    const otherCommand = path.join(otherBin, "codex");
    makeExecutable(otherCommand);
    const options = {
      homeDir: home,
      envPath: `${path.join(home, ".local", "bin")}:${otherBin}`,
      platform: "darwin",
    };
    const result = await discovery.inspectCodexCommandDiscoverable(target, options);
    assert(result.state === "ready" && result.commandPath === otherCommand, "existing command wins");
    assert(!result.managed, "existing command must not be claimed by the plugin");
    assert(!existsSync(path.join(home, ".local", "bin")), "ready command must not create a link");
    assert(!(await discovery.disconnectManagedCodex(options)), "nothing managed should be removed");
    assert(existsSync(otherCommand), "existing command must remain untouched");
  }

  {
    const home = makeHome(tempRoot, "ordinary-file");
    const shim = path.join(home, ".local", "bin", "codex");
    mkdirSync(path.dirname(shim), { recursive: true });
    writeFileSync(shim, "user-owned-file");
    const options = { homeDir: home, envPath: path.dirname(shim), platform: "darwin" };
    const result = await discovery.connectCodexCommand(target, options);
    assert(result.state === "conflict", "ordinary file must be reported as a conflict");
    assert(readFileSync(shim, "utf8") === "user-owned-file", "ordinary file must not be overwritten");
    assert(!existsSync(path.join(path.dirname(shim), markerName)), "conflict must not create a marker");
  }

  {
    const home = makeHome(tempRoot, "foreign-broken-link");
    const shim = path.join(home, ".local", "bin", "codex");
    const missingOther = path.join(tempRoot, "foreign-missing");
    mkdirSync(path.dirname(shim), { recursive: true });
    symlinkSync(missingOther, shim);
    const options = { homeDir: home, envPath: path.dirname(shim), platform: "darwin" };
    const result = await discovery.connectCodexCommand(target, options);
    assert(result.state === "conflict", "foreign symlink must be reported as a conflict");
    assert(readlinkSync(shim) === missingOther, "foreign symlink must not be replaced");
    assert(!existsSync(path.join(path.dirname(shim), markerName)), "foreign link must not be claimed");
  }

  {
    const home = makeHome(tempRoot, "path-not-visible");
    const visibleBin = path.join(tempRoot, "visible-but-unrelated");
    mkdirSync(visibleBin, { recursive: true });
    const options = { homeDir: home, envPath: visibleBin, platform: "darwin" };
    const result = await discovery.connectCodexCommand(target, options);
    assert(result.state === "needs-path", "invisible user bins must report needs-path");
    assert(!existsSync(path.join(home, ".local", "bin")), "needs-path must not create a directory");
  }

  {
    const home = makeHome(tempRoot, "existing-unmanaged-link");
    const shim = path.join(home, ".local", "bin", "codex");
    mkdirSync(path.dirname(shim), { recursive: true });
    symlinkSync(target, shim);
    const options = { homeDir: home, envPath: path.dirname(shim), platform: "darwin" };
    const result = await discovery.inspectCodexCommandDiscoverable(target, options);
    assert(result.state === "ready" && result.ready, "accurate existing link is ready");
    assert(!result.managed, "existing unmanaged link must not be claimed");
    assert(!(await discovery.disconnectManagedCodex(options)), "unmanaged link must not be removed");
    assert(readlinkSync(shim) === target, "unmanaged link must remain intact");
  }

  {
    const home = makeHome(tempRoot, "repair-managed");
    const bin = path.join(home, ".local", "bin");
    const shim = path.join(bin, "codex");
    const oldTarget = path.join(tempRoot, "old-missing-codex");
    mkdirSync(bin, { recursive: true });
    symlinkSync(oldTarget, shim);
    writeFileSync(path.join(bin, markerName), JSON.stringify({ targetPath: oldTarget }));
    const options = { homeDir: home, envPath: bin, platform: "darwin" };
    const before = await discovery.inspectCodexCommandDiscoverable(target, options);
    assert(before.state === "needs-consent" && before.managed, "broken managed link is repairable");
    const repaired = await discovery.connectCodexCommand(target, options);
    assert(repaired.state === "ready" && repaired.managed, "managed link should be repaired");
    assert(readlinkSync(shim) === target, "repair should update the target");
    assert(await discovery.disconnectManagedCodex(options), "repaired managed link should be removable");
  }

  {
    const home = makeHome(tempRoot, "repurposed-managed");
    const bin = path.join(home, ".local", "bin");
    const shim = path.join(bin, "codex");
    const markerTarget = path.join(tempRoot, "marker-target-missing");
    const otherTarget = path.join(tempRoot, "other-target-missing");
    mkdirSync(bin, { recursive: true });
    symlinkSync(otherTarget, shim);
    writeFileSync(path.join(bin, markerName), JSON.stringify({ targetPath: markerTarget }));
    const options = { homeDir: home, envPath: bin, platform: "darwin" };
    const result = await discovery.connectCodexCommand(target, options);
    assert(result.state === "conflict", "repurposed managed link must not be overwritten");
    assert(readlinkSync(shim) === otherTarget, "repurposed target must remain unchanged");
    assert(!(await discovery.disconnectManagedCodex(options)), "repurposed link must not be deleted");
    assert(lstatSync(shim).isSymbolicLink(), "repurposed link should still exist");
  }

  {
    const home = makeHome(tempRoot, "home-bin-visible");
    const bin = path.join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const options = { homeDir: home, envPath: bin, platform: "darwin" };
    const result = await discovery.connectCodexCommand(target, options);
    assert(result.state === "ready" && result.commandPath === path.join(bin, "codex"), "~/bin should be supported");
    assert(!existsSync(path.join(home, ".local")), "unused ~/.local should not be created");
    assert(await discovery.disconnectManagedCodex(options), "~/bin managed link should be removable");
  }

  {
    const home = makeHome(tempRoot, "unavailable");
    const bin = path.join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const options = { homeDir: home, envPath: bin, platform: "darwin" };
    const result = await discovery.connectCodexCommand(null, options);
    assert(result.state === "unavailable", "missing target must be unavailable");
    assert(!existsSync(path.join(bin, "codex")), "unavailable target must not create a link");
  }

  process.stdout.write("Codex discovery verification passed (9 isolated scenarios).\n");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
