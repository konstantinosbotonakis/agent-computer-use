import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultGroupColor, GROUP_COLORS, groupColor } from "../src/browser.mjs";
import { startMcpClient } from "./mcp-client.mjs";

test("a group title always gets the same colour", () => {
  // These are pinned, so a change to the hash is noticed: it would recolour everyone's tasks.
  assert.equal(groupColor("🤖 Agent task"), "green");
  assert.equal(groupColor("🔎 Check pricing page"), "cyan");
  assert.equal(groupColor("Task A"), "pink");
  assert.equal(groupColor("Task B"), "purple");
  for (let run = 0; run < 3; run++) assert.equal(groupColor("Task A"), "pink");
});

test("group colours are real Chrome colours, never grey, and use the whole range", () => {
  const seen = new Set();
  for (let number = 0; number < 200; number++) seen.add(groupColor(`task ${number}`));
  assert.equal(seen.has("grey"), false);
  for (const color of seen) assert.ok(GROUP_COLORS.includes(color));
  assert.equal(seen.size, GROUP_COLORS.length - 1);
});

test("AGENT_COMPUTER_USE_COLOR sets the colour of new groups, and a typo is reported", () => {
  assert.equal(defaultGroupColor("Task A", {}), "pink");
  assert.equal(defaultGroupColor("Task A", { AGENT_COMPUTER_USE_COLOR: "" }), "pink");
  assert.equal(defaultGroupColor("Task A", { AGENT_COMPUTER_USE_COLOR: " Orange " }), "orange");
  assert.equal(defaultGroupColor("Task A", { AGENT_COMPUTER_USE_COLOR: "grey" }), "grey", "grey is allowed when asked for");
  assert.throws(() => defaultGroupColor("Task A", { AGENT_COMPUTER_USE_COLOR: "teal" }), /must be one of grey, blue.*not "teal"/);
});

test("tab_open takes any of Chrome's tab group colours and nothing else", async (t) => {
  const client = await startMcpClient();
  t.after(client.stop);
  const { inputSchema } = await client.tool("tab_open");
  assert.deepEqual(inputSchema.properties.color.enum, ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
  assert.deepEqual(inputSchema.required, ["url"]);

  const bad = await client.call("tools/call", { name: "tab_open", arguments: { url: "https://example.com", color: "teal" } });
  assert.equal(bad.result.isError, true);
});

test("tab_open reports a mistyped AGENT_COMPUTER_USE_COLOR instead of ignoring it", async (t) => {
  const client = await startMcpClient({ AGENT_COMPUTER_USE_COLOR: "teal" });
  t.after(client.stop);
  const result = await client.callTool("tab_open", { url: "https://example.com" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /AGENT_COMPUTER_USE_COLOR must be one of/);
});
