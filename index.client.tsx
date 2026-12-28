import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SharedSessionSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "shared-sessions",
    title: "共享会话",
    icon: "MessagesSquare",
    Component: SharedSessionSettingsScreen,
  });
  return () => {};
}
