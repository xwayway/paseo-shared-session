import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readlink,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type CodexDiscoveryState =
  | "checking"
  | "ready"
  | "needs-consent"
  | "needs-path"
  | "conflict"
  | "unavailable";

export interface CodexDiscoveryStatus {
  state: CodexDiscoveryState;
  ready: boolean;
  commandPath: string | null;
  targetPath: string | null;
  shimPath: string | null;
  managed: boolean;
  error: string | null;
}

export interface CodexDiscoveryOptions {
  homeDir?: string;
  envPath?: string;
  platform?: NodeJS.Platform;
}

interface ResolvedDiscoveryOptions {
  homeDir: string;
  envPath: string;
  platform: NodeJS.Platform;
}

interface ManagedMarker {
  targetPath: string;
}

const MARKER_NAME = ".codex.paseo-shared-session.json";
const STANDARD_USER_BINS = [".local/bin", "bin"] as const;

function resolveOptions(options: CodexDiscoveryOptions = {}): ResolvedDiscoveryOptions {
  return {
    homeDir: options.homeDir ?? os.homedir(),
    envPath: options.envPath ?? process.env.PATH ?? process.env.Path ?? "",
    platform: options.platform ?? process.platform,
  };
}

function pathEntries(options: ResolvedDiscoveryOptions): string[] {
  const delimiter = options.platform === "win32" ? ";" : ":";
  return options.envPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function normalizedPath(value: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function isExecutableFile(
  candidate: string,
  options: ResolvedDiscoveryOptions,
): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (options.platform !== "win32") {
      await access(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(
  command: string,
  options: ResolvedDiscoveryOptions,
): Promise<string | null> {
  const names =
    options.platform === "win32"
      ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command]
      : [command];
  for (const dir of pathEntries(options)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await isExecutableFile(candidate, options)) return candidate;
    }
  }
  return null;
}

function userBinPaths(options: ResolvedDiscoveryOptions): string[] {
  return STANDARD_USER_BINS.map((relative) => path.join(options.homeDir, relative));
}

function chooseVisibleUserBin(options: ResolvedDiscoveryOptions): string | null {
  const visible = new Set(
    pathEntries(options).map((entry) => normalizedPath(entry, options.platform)),
  );
  for (const candidate of userBinPaths(options)) {
    if (visible.has(normalizedPath(candidate, options.platform))) return candidate;
  }
  return null;
}

function defaultShimPath(options: ResolvedDiscoveryOptions): string {
  return path.join(userBinPaths(options)[0], "codex");
}

function markerPathForShim(shimPath: string): string {
  return path.join(path.dirname(shimPath), MARKER_NAME);
}

async function readMarker(shimPath: string): Promise<ManagedMarker | null> {
  try {
    const parsed = JSON.parse(
      await readFile(markerPathForShim(shimPath), "utf8"),
    ) as Partial<ManagedMarker>;
    if (
      typeof parsed.targetPath === "string" &&
      parsed.targetPath.length > 0 &&
      path.isAbsolute(parsed.targetPath)
    ) {
      return { targetPath: parsed.targetPath };
    }
  } catch {
    // No valid marker means this plugin does not own the link.
  }
  return null;
}

async function linkPointsTo(
  shimPath: string,
  targetPath: string,
  options: ResolvedDiscoveryOptions,
): Promise<boolean> {
  try {
    const linkTarget = await readlink(shimPath);
    return (
      normalizedPath(path.resolve(path.dirname(shimPath), linkTarget), options.platform) ===
      normalizedPath(targetPath, options.platform)
    );
  } catch {
    return false;
  }
}

async function markerOwnsLink(
  shimPath: string,
  marker: ManagedMarker | null,
  options: ResolvedDiscoveryOptions,
): Promise<boolean> {
  if (!marker) return false;
  try {
    const current = await lstat(shimPath);
    if (!current.isSymbolicLink()) return false;
    return await linkPointsTo(shimPath, marker.targetPath, options);
  } catch {
    return false;
  }
}

function isStandardShimPath(
  candidate: string,
  options: ResolvedDiscoveryOptions,
): boolean {
  const normalized = normalizedPath(candidate, options.platform);
  return userBinPaths(options).some(
    (bin) =>
      normalizedPath(path.join(bin, "codex"), options.platform) === normalized,
  );
}

async function inspect(
  targetPath: string | null,
  options: ResolvedDiscoveryOptions,
): Promise<CodexDiscoveryStatus> {
  const existing = await findOnPath("codex", options);
  if (existing) {
    const marker = await readMarker(existing);
    const managed = await markerOwnsLink(existing, marker, options);
    return {
      state: "ready",
      ready: true,
      commandPath: existing,
      targetPath,
      shimPath: managed || isStandardShimPath(existing, options) ? existing : null,
      managed,
      error: null,
    };
  }

  if (!targetPath) {
    return {
      state: "unavailable",
      ready: false,
      commandPath: null,
      targetPath: null,
      shimPath: null,
      managed: false,
      error: "找不到 Codex Desktop 内置 CLI 或可配置的 Codex 命令。",
    };
  }

  if (!(await isExecutableFile(targetPath, options))) {
    return {
      state: "unavailable",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath: null,
      managed: false,
      error: `Codex CLI 目标不可执行：${targetPath}`,
    };
  }

  if (options.platform === "win32") {
    return {
      state: "needs-path",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath: null,
      managed: false,
      error: "Windows 请把 Codex CLI 所在目录加入 PATH；本插件不会创建符号链接。",
    };
  }

  const visibleBin = chooseVisibleUserBin(options);
  if (!visibleBin) {
    return {
      state: "needs-path",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath: defaultShimPath(options),
      managed: false,
      error:
        "Paseo 的 PATH 中没有 ~/.local/bin 或 ~/bin；请先把其中一个目录加入 PATH。",
    };
  }

  const shimPath = path.join(visibleBin, "codex");
  const marker = await readMarker(shimPath);
  let current: Awaited<ReturnType<typeof lstat>>;
  try {
    current = await lstat(shimPath);
  } catch {
    return {
      state: "needs-consent",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath,
      managed: false,
      error: null,
    };
  }

  if (!current.isSymbolicLink()) {
    return {
      state: "conflict",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath,
      managed: false,
      error: `${shimPath} 已存在且不是符号链接，插件不会覆盖它。`,
    };
  }

  if (marker) {
    if (!(await linkPointsTo(shimPath, marker.targetPath, options))) {
      return {
        state: "conflict",
        ready: false,
        commandPath: null,
        targetPath,
        shimPath,
        managed: false,
        error: `${shimPath} 已不再是插件创建的目标，插件不会覆盖它。`,
      };
    }
    return {
      state: "needs-consent",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath,
      managed: true,
      error: `插件管理的链接当前不可用或需要更新：${shimPath}`,
    };
  }

  if (await linkPointsTo(shimPath, targetPath, options)) {
    return {
      state: "conflict",
      ready: false,
      commandPath: null,
      targetPath,
      shimPath,
      managed: false,
      error: `${shimPath} 是用户创建但当前不可执行的链接，插件不会接管它。`,
    };
  }

  return {
    state: "conflict",
    ready: false,
    commandPath: null,
    targetPath,
    shimPath,
    managed: false,
    error: `${shimPath} 指向其他程序，插件不会覆盖用户创建的链接。`,
  };
}

export function inspectCodexCommandDiscoverable(
  targetPath: string | null,
  options: CodexDiscoveryOptions = {},
): Promise<CodexDiscoveryStatus> {
  return inspect(targetPath, resolveOptions(options));
}

export async function connectCodexCommand(
  targetPath: string | null,
  options: CodexDiscoveryOptions = {},
): Promise<CodexDiscoveryStatus> {
  const resolved = resolveOptions(options);
  const status = await inspect(targetPath, resolved);
  if (
    status.ready ||
    status.state === "conflict" ||
    status.state === "unavailable" ||
    status.state === "needs-path" ||
    !targetPath ||
    !status.shimPath
  ) {
    return status;
  }

  await mkdir(path.dirname(status.shimPath), { recursive: true, mode: 0o755 });
  try {
    const current = await lstat(status.shimPath);
    if (
      current.isSymbolicLink() &&
      status.managed &&
      (await markerOwnsLink(status.shimPath, await readMarker(status.shimPath), resolved))
    ) {
      await unlink(status.shimPath);
    } else {
      return inspect(targetPath, resolved);
    }
  } catch {
    // No link exists yet.
  }

  await symlink(targetPath, status.shimPath, "file");
  await writeFile(
    markerPathForShim(status.shimPath),
    JSON.stringify({ targetPath } satisfies ManagedMarker),
    { encoding: "utf8", mode: 0o600 },
  );
  return inspect(targetPath, resolved);
}

export async function disconnectManagedCodex(
  options: CodexDiscoveryOptions = {},
): Promise<boolean> {
  const resolved = resolveOptions(options);
  let removed = false;
  for (const bin of userBinPaths(resolved)) {
    const shimPath = path.join(bin, "codex");
    const marker = await readMarker(shimPath);
    if (!marker || !(await markerOwnsLink(shimPath, marker, resolved))) continue;
    try {
      await unlink(shimPath);
      await unlink(markerPathForShim(shimPath)).catch(() => undefined);
      removed = true;
    } catch {
      // Leave an inaccessible or concurrently removed link untouched.
    }
  }
  return removed;
}
