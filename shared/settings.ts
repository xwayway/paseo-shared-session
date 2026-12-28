import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const sharedSessionSettings = defineSettings({
  id: "paseo-shared-session",
  scope: "host",
  version: 2,
  migrate: (values, fromVersion) => {
    if (
      fromVersion < 2 &&
      values &&
      typeof values === "object" &&
      !Array.isArray(values)
    ) {
      return {
        ...values,
        codexDesktopConnection: "ask",
      };
    }
    return values;
  },
  schema: z.object({
    enabled: z.boolean().default(true),
    autoMirrorDesktopThreads: z.boolean().default(true),
    autoStartDaemon: z.boolean().default(true),
    scanIntervalSeconds: z.number().int().min(5).max(300).default(15),
    codexCommand: z.string().default(""),
    paseoCommand: z.string().default(""),
    codexDesktopConnection: z.enum(["ask", "enabled", "skipped"]).default("ask"),
  }),
});

export type SharedSessionSettings = z.infer<typeof sharedSessionSettings.schema>;
