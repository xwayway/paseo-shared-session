import { randomBytes } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type BrokerStateMode = "embedded" | "standalone";

export interface BrokerState {
  url: string;
  pid: number;
  mode: BrokerStateMode;
  updatedAt: string;
}

export function brokerStatePath(): string {
  const user =
    typeof process.getuid === "function" ? String(process.getuid()) : os.userInfo().username;
  return path.join(os.tmpdir(), `paseo-shared-session-broker-${user}.json`);
}

export async function readBrokerState(): Promise<BrokerState | null> {
  try {
    const parsed = JSON.parse(await readFile(brokerStatePath(), "utf8")) as Partial<BrokerState>;
    if (
      typeof parsed.url !== "string" ||
      typeof parsed.pid !== "number" ||
      (parsed.mode !== "embedded" && parsed.mode !== "standalone")
    ) {
      return null;
    }
    return {
      url: parsed.url,
      pid: parsed.pid,
      mode: parsed.mode,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

export async function writeBrokerState(
  url: string,
  mode: BrokerStateMode = "embedded",
): Promise<void> {
  const target = brokerStatePath();
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(
    temporary,
    JSON.stringify({ url, pid: process.pid, mode, updatedAt: new Date().toISOString() }),
    { encoding: "utf8", mode: 0o600, flag: "wx" },
  );
  await rename(temporary, target);
}

export async function removeBrokerState(expectedUrl?: string | null): Promise<void> {
  const target = brokerStatePath();
  try {
    if (expectedUrl) {
      const current = JSON.parse(await readFile(target, "utf8")) as { url?: unknown };
      if (typeof current.url === "string" && current.url !== expectedUrl) return;
    }
    await unlink(target);
  } catch {
    // The state file may already be gone after a crash or another instance stopping.
  }
}
