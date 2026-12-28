import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command, [...args], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore a process that already exited.
      }
      const hardTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore a process that already exited.
          }
        }
      }, 2_000);
      hardTimer.unref?.();
    }, options.timeoutMs ?? 30_000);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };

    child.on("error", (error) => {
      stderr = stderr ? `${stderr}\n${error.message}` : error.message;
      finish(1);
    });
    child.on("close", (code) => finish(code));
  });
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      await access(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export async function resolveExecutable(
  configured: string,
  fallbackCandidates: readonly string[],
  defaultNames: readonly string[],
): Promise<string | null> {
  const trimmed = configured.trim();
  if (trimmed) {
    if (trimmed.includes("/") || trimmed.includes("\\")) {
      const expanded = trimmed.startsWith("~/")
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;
      return (await isExecutable(path.resolve(expanded))) ? path.resolve(expanded) : null;
    }
  }

  const baseNames = trimmed ? [trimmed] : [...defaultNames];
  const names =
    process.platform === "win32"
      ? baseNames.flatMap((name) => (/\.(?:exe|cmd|bat)$/i.test(name) ? [name] : [name, `${name}.exe`]))
      : baseNames;
  const pathDirs = (process.env.PATH ?? process.env.Path ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const candidates = [
    ...fallbackCandidates,
    ...pathDirs.flatMap((dir) => names.map((name) => path.join(dir, name))),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    if (await isExecutable(resolved)) return resolved;
  }
  return null;
}

export function parseLastJsonObject(output: string): Record<string, unknown> | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  for (const candidate of [trimmed, ...trimmed.split(/\r?\n/).reverse()]) {
    const line = candidate.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next line.
    }
  }
  return null;
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function firstErrorLine(result: CommandResult, fallback: string): string {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = lines.find((line) => /^error:/i.test(line)) ?? lines[0];
  return errorLine ?? fallback;
}
