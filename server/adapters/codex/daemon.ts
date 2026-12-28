import path from "node:path";
import type { DaemonStatus } from "../../../shared/model";
import { resolveCodexHome } from "./environment";
import {
  asNonEmptyString,
  firstErrorLine,
  parseLastJsonObject,
  runCommand,
} from "../../process-utils";

export class CodexDaemonManager {
  private codexCommand: string | null = null;
  private status: DaemonStatus = {
    state: "unknown",
    socketPath: "",
    codexHome: "",
    codexVersion: null,
    serverVersion: null,
    error: null,
    checkedAt: null,
  };
  private inflight: Promise<DaemonStatus> | null = null;

  constructor(private readonly onStatus: (status: DaemonStatus) => void) {}

  setCommand(command: string | null): void {
    this.codexCommand = command;
  }

  snapshot(): DaemonStatus {
    return { ...this.status };
  }

  async probe(): Promise<DaemonStatus> {
    const codexHome = await resolveCodexHome();
    const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");
    if (!this.codexCommand) {
      return this.publish({
        ...this.status,
        state: "error",
        socketPath,
        codexHome,
        error: "找不到 Codex CLI 可执行文件。请在设置中填写完整的 codexCommand 路径。",
        checkedAt: new Date().toISOString(),
      });
    }
    const result = await runCommand(
      this.codexCommand,
      ["app-server", "daemon", "version"],
      {
        env: { ...process.env, CODEX_HOME: codexHome },
        timeoutMs: 8_000,
      },
    );
    const parsed = parseLastJsonObject(result.stdout);
    const running =
      result.code === 0 && asNonEmptyString(parsed?.status)?.toLowerCase() === "running";
    if (running) {
      return this.publish({
        state: "running",
        socketPath: asNonEmptyString(parsed?.socketPath) ?? socketPath,
        codexHome,
        codexVersion: asNonEmptyString(parsed?.cliVersion),
        serverVersion: asNonEmptyString(parsed?.appServerVersion),
        error: null,
        checkedAt: new Date().toISOString(),
      });
    }
    const wasRunning = this.status.state === "running";
    return this.publish({
      state: "stopped",
      socketPath,
      codexHome,
      codexVersion: null,
      serverVersion: null,
      error: wasRunning
        ? null
        : result.code === 0
          ? null
          : firstErrorLine(result, "无法读取 Codex shared daemon 状态。"),
      checkedAt: new Date().toISOString(),
    });
  }

  async ensureRunning(): Promise<DaemonStatus> {
    if (this.inflight) return this.inflight;
    this.inflight = this.ensureRunningInner().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async ensureRunningInner(): Promise<DaemonStatus> {
    const current = await this.probe();
    if (current.state === "running") return current;
    const codexHome = await resolveCodexHome();
    const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");
    if (!this.codexCommand) return current;

    this.publish({
      ...current,
      state: "starting",
      error: null,
      checkedAt: new Date().toISOString(),
    });
    let result = await runCommand(
      this.codexCommand,
      ["app-server", "daemon", "start", "--enable", "goals"],
      {
        env: { ...process.env, CODEX_HOME: codexHome },
        timeoutMs: 30_000,
      },
    );
    if (
      result.code !== 0 &&
      !result.timedOut &&
      /(unknown|unrecognized|unsupported|invalid).*(feature|goals)|goals.*(unknown|unrecognized|unsupported|not found)/i.test(
        `${result.stderr}\n${result.stdout}`,
      )
    ) {
      result = await runCommand(
        this.codexCommand,
        ["app-server", "daemon", "start"],
        {
          env: { ...process.env, CODEX_HOME: codexHome },
          timeoutMs: 30_000,
        },
      );
    }
    const next = await this.probe();
    if (next.state === "running") return next;
    const error = result.timedOut
      ? "启动 Codex shared daemon 超时。"
      : firstErrorLine(result, "Codex shared daemon 没有成功启动。");
    return this.publish({
      state: "error",
      socketPath,
      codexHome,
      codexVersion: next.codexVersion,
      serverVersion: next.serverVersion,
      error,
      checkedAt: new Date().toISOString(),
    });
  }

  private publish(status: DaemonStatus): DaemonStatus {
    const normalized: DaemonStatus = { ...status };
    this.status = normalized;
    this.onStatus({ ...normalized });
    return { ...normalized };
  }
}
