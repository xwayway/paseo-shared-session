import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../../process-utils";

function macAppExecutable(appName: string, relative: readonly string[]): string {
  return path.join("/Applications", `${appName}.app`, "Contents", ...relative);
}

export function resolveCodexHome(): Promise<string> {
  const raw =
    process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const resolved = path.resolve(raw);
  return realpath(resolved).catch(() => resolved);
}

export async function resolveCodexExecutable(
  configured: string,
): Promise<string | null> {
  const managedCodex =
    process.env.CODEX_CLI_PATH?.trim() ||
    path.join(
      os.homedir(),
      ".codex",
      "packages",
      "app-server-daemon",
      "current",
      "bin",
      "codex",
    );
  return resolveExecutable(
    configured,
    [
      managedCodex,
      macAppExecutable("ChatGPT", [
        "Resources",
        "codex-cli",
        "bin",
        "codex",
      ]),
    ],
    ["codex"],
  );
}
