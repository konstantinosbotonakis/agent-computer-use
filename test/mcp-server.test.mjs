import assert from "node:assert/strict";
import { test } from "node:test";
import { startMcpClient } from "./mcp-client.mjs";

const browserTools = [
  "click", "console_messages", "evaluate", "handle_dialog", "hover", "navigate", "network_requests", "press_key", "profile_use", "profiles_list",
  "screenshot", "scroll", "select_option", "snapshot", "tab_claim", "tab_close", "tab_open", "tabs_list", "type", "wait_for",
];
const desktopTools = [
  "desktop_action", "desktop_apps", "desktop_focus", "desktop_keep_awake", "desktop_menu", "desktop_open", "desktop_press_key",
  "desktop_screenshot", "desktop_set_value", "desktop_snapshot", "desktop_status", "desktop_type",
];
const allTools = [...browserTools, ...(process.platform === "darwin" ? desktopTools : [])].sort();

test("the MCP server lists its tools and explains when Chrome is unreachable", async (t) => {
  const client = await startMcpClient();
  t.after(client.stop);

  assert.deepEqual(await client.toolNames(), allTools);

  for (const name of ["tabs_list", "profiles_list"]) {
    const called = await client.callTool(name);
    assert.equal(called.isError, true);
    assert.match(called.content[0].text, /not reachable/);
  }
});
