import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { snapshotSchema } from "./model";

const emptyInput = z.object({});

export const getSnapshotRpc = defineRpc({
  name: "shared-sessions.get-snapshot",
  input: emptyInput,
  output: snapshotSchema,
});

export const scanNowRpc = defineRpc({
  name: "shared-sessions.scan-now",
  input: emptyInput,
  output: snapshotSchema,
});

export const startDaemonRpc = defineRpc({
  name: "shared-sessions.start-daemon",
  input: emptyInput,
  output: snapshotSchema,
});

export const checkCodexDiscoveryRpc = defineRpc({
  name: "shared-sessions.check-codex-discovery",
  input: emptyInput,
  output: snapshotSchema,
});
