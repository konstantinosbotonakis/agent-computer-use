import assert from "node:assert/strict";
import { test } from "node:test";
import { isScriptUrl, toolAllowed } from "../src/mcp-server.mjs";
import { startMcpClient } from "./mcp-client.mjs";

test("a tool is allowed unless its variable is 0 or false", () => {
  const variable = "AGENT_COMPUTER_USE_ALLOW_CLAIM";
  for (const value of [undefined, "", "1", "true", "yes", "anything"]) assert.equal(toolAllowed(variable, { [variable]: value }), true, `${value}`);
  for (const value of ["0", "false", "FALSE", "False", " false ", " 0 "]) assert.equal(toolAllowed(variable, { [variable]: value }), false, `${value}`);
  assert.equal(toolAllowed(variable, {}), true);
});

async function browserToolNames(t, env) {
  const client = await startMcpClient(env);
  t.after(client.stop);
  return (await client.toolNames()).filter((name) => !name.startsWith("desktop_"));
}

test("tab_claim and evaluate are registered by default", async (t) => {
  const names = await browserToolNames(t, {});
  assert.ok(names.includes("tab_claim"));
  assert.ok(names.includes("evaluate"));
});

test("AGENT_COMPUTER_USE_ALLOW_CLAIM=0 or false leaves tab_claim out and nothing else", async (t) => {
  const all = await browserToolNames(t, {});
  for (const value of ["0", "false"]) {
    const names = await browserToolNames(t, { AGENT_COMPUTER_USE_ALLOW_CLAIM: value });
    assert.deepEqual(names, all.filter((name) => name !== "tab_claim"), value);
  }
});

test("AGENT_COMPUTER_USE_ALLOW_EVALUATE=0 or false leaves evaluate out and nothing else", async (t) => {
  const all = await browserToolNames(t, {});
  for (const value of ["0", "false"]) {
    const names = await browserToolNames(t, { AGENT_COMPUTER_USE_ALLOW_EVALUATE: value });
    assert.deepEqual(names, all.filter((name) => name !== "evaluate"), value);
  }
});

test("the two switches work together and do not affect each other", async (t) => {
  const all = await browserToolNames(t, {});
  const names = await browserToolNames(t, { AGENT_COMPUTER_USE_ALLOW_CLAIM: "0", AGENT_COMPUTER_USE_ALLOW_EVALUATE: "false" });
  assert.deepEqual(names, all.filter((name) => name !== "tab_claim" && name !== "evaluate"));
  assert.equal((await browserToolNames(t, { AGENT_COMPUTER_USE_ALLOW_CLAIM: "1", AGENT_COMPUTER_USE_ALLOW_EVALUATE: "true" })).length, all.length);
});

test("isScriptUrl sees javascript: addresses however they are written", () => {
  for (const url of ["javascript:alert(1)", "JavaScript:alert(1)", "  javascript:alert(1)", "\n\tjavascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)"]) {
    assert.equal(isScriptUrl(url), true, JSON.stringify(url));
  }
  for (const url of ["https://example.com", "https://example.com/?next=javascript:alert(1)", "about:blank", "data:text/html,hi", "", "javascripts:x", "notjavascript:x"]) {
    assert.equal(isScriptUrl(url), false, JSON.stringify(url));
  }
});

test("with evaluate turned off, javascript: addresses are refused by navigate and tab_open", async (t) => {
  const client = await startMcpClient({ AGENT_COMPUTER_USE_ALLOW_EVALUATE: "0" });
  t.after(client.stop);
  for (const [tool, args] of [
    ["tab_open", { url: "javascript:alert(1)" }],
    ["navigate", { tabId: 1, url: " JavaScript:alert(1)" }],
  ]) {
    const result = await client.callTool(tool, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /javascript: addresses are not allowed/, tool);
  }
});

test("with evaluate on, javascript: addresses are not stopped by this server", async (t) => {
  const client = await startMcpClient({});
  t.after(client.stop);
  const result = await client.callTool("tab_open", { url: "javascript:alert(1)" });
  assert.match(result.content[0].text, /not reachable/, "it got as far as looking for Chrome");
});

test("AGENT_COMPUTER_USE_ALLOW_PROFILE_SWITCH=0 leaves out profile_use and the profile option of tab_open", async (t) => {
  const all = await browserToolNames(t, {});
  assert.ok(all.includes("profile_use"));
  const allowed = await startMcpClient({});
  t.after(allowed.stop);
  assert.ok("profile" in (await allowed.tool("tab_open")).inputSchema.properties);
  for (const value of ["0", "false"]) {
    const client = await startMcpClient({ AGENT_COMPUTER_USE_ALLOW_PROFILE_SWITCH: value });
    t.after(client.stop);
    assert.deepEqual((await client.toolNames()).filter((name) => !name.startsWith("desktop_")), all.filter((name) => name !== "profile_use"), value);
    assert.equal("profile" in (await client.tool("tab_open")).inputSchema.properties, false, value);
  }
});
