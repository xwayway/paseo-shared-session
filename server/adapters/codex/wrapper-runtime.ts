import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BRIDGE_SCRIPT_HASH,
  BRIDGE_SCRIPT_SOURCE,
} from "./generated/bridge-source";
import { resolveExecutable } from "../../process-utils";

export interface WrapperRuntime {
  nodePath: string | null;
  scriptPath: string | null;
  error: string | null;
}

function macAppExecutable(appName: string, relative: readonly string[]): string {
  return path.join("/Applications", `${appName}.app`, "Contents", ...relative);
}

export async function resolvePaseoExecutable(configured: string): Promise<string | null> {
  const paseoFromExecutable = path.resolve(
    path.dirname(process.execPath),
    process.platform === "darwin" ? "../Resources/bin/paseo" : "paseo",
  );
  const envPath = process.env.PASEO_CLI_PATH?.trim();
  return resolveExecutable(
    configured,
    [
      ...(envPath ? [envPath] : []),
      paseoFromExecutable,
      macAppExecutable("Paseo", ["Resources", "bin", "paseo"]),
    ],
    ["paseo"],
  );
}

async function resolveNodeExecutable(): Promise<string | null> {
  const runningInsideElectron =
    typeof process.versions.electron === "string" && process.versions.electron.length > 0;
  if (!runningInsideElectron && path.isAbsolute(process.execPath)) {
    return process.execPath;
  }
  return resolveExecutable(
    "",
    [
      process.platform === "win32"
        ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs", "node.exe")
        : "/opt/homebrew/bin/node",
      ...(process.platform === "win32" ? [] : ["/usr/local/bin/node", "/usr/bin/node"]),
    ],
    ["node"],
  );
}

export async function createWrapperRuntime(): Promise<WrapperRuntime> {
  const [nodePath, tempDir] = await Promise.all([
    resolveNodeExecutable(),
    mkdtemp(path.join(os.tmpdir(), "paseo-shared-session-")),
  ]);
  const scriptPath = path.join(tempDir, `bridge-${BRIDGE_SCRIPT_HASH}.mjs`);
  await writeFile(scriptPath, BRIDGE_SCRIPT_SOURCE, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  if (!nodePath) {
    return {
      nodePath: null,
      scriptPath,
      error:
        "找不到可执行的 Node.js。插件仍可运行，但 Paseo 会话会退回独立的 Codex 进程，无法与 Desktop 共享。",
    };
  }
  return { nodePath, scriptPath, error: null };
}
