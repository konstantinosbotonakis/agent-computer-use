import assert from "node:assert/strict";
import { test } from "node:test";
import { startMcpClient } from "./mcp-client.mjs";

const browserTools = [
  "ask_user", "click", "console_messages", "downloads", "drag", "evaluate", "find", "handle_dialog", "hover", "navigate", "network_requests",
  "page_text", "press_key", "profile_use", "profiles_list", "recording", "screenshot", "scroll", "select_option", "snapshot", "tab_claim", "tab_close",
  "tab_open", "tabs_list", "type", "upload_file", "viewport", "wait_for",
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

test("wait_for takes time and timeout as agents used to other browser tools write them", async (t) => {
  const client = await startMcpClient();
  t.after(client.stop);

  assert.match((await client.callTool("wait_for", { tabId: 1 })).content[0].text, /Give text or textGone to wait for, or seconds \(or time\) to wait\./);
  // A plain wait needs nothing from Chrome.
  assert.equal((await client.callTool("wait_for", { tabId: 1, time: 2 })).content[0].text, "Waited 2 seconds.");
  // Past the checks, waiting for text goes to Chrome, which this test does not have.
  assert.match((await client.callTool("wait_for", { tabId: 1, text: "Saved", timeout: 10_000 })).content[0].text, /not reachable/);
});
