import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMessageReader, encodeMessage } from "../src/native-messaging.mjs";
import { startMcpClient } from "./mcp-client.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const HOST_SCRIPT = fileURLToPath(new URL("../src/native-host.mjs", import.meta.url));

// The order of profiles_list follows the host's file names, which are process ids, so it is not
// the order the hosts were started in. Tests that compare lists put them in a fixed order first.
const byId = (list) => [...list].sort((a, b) => a.id.localeCompare(b.id));

// Starts a real native host and plays the extension behind it, for one pretend Chrome profile.
async function startProfile(stateDir, info) {
  const host = spawn(process.execPath, [HOST_SCRIPT], { env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir } });
  host.stdout.on(
    "data",
    createMessageReader(({ agent, id, op }) => {
      const result = op === "ping" ? { version: "test", ...info } : op === "tabs.list" ? { tabs: [{ tabId: 1, title: `a tab in ${info.profile}` }] } : undefined;
      // Opening a tab needs a real page, so the pretend extension says which profile was asked.
      if (op === "tabs.open") host.stdin.write(encodeMessage({ agent, id, error: `tabs.open reached ${info.profile}` }));
      else if (result) host.stdin.write(encodeMessage({ agent, id, result }));
    }),
  );
  // What an agent finds the host by: its socket, or on Windows the marker it leaves for its pipe.
  const socket = path.join(stateDir, "hosts", `${host.pid}.${process.platform === "win32" ? "pipe" : "sock"}`);
  for (let attempt = 0; attempt < 100 && !fs.existsSync(socket); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(socket), true, "the host made its socket");
  return { host, socket };
}

test("the MCP server finds each profile's host, uses the newest, and honours AGENT_COMPUTER_USE_PROFILE", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const profiles = [
    await startProfile(stateDir, { profile: "work@example.com", browser: "Chrome", lastFocusedAt: Date.parse("2026-11-29T09:00:00Z") }),
    await startProfile(stateDir, { profile: "home@example.com", browser: "Brave", lastFocusedAt: Date.parse("2026-11-29T10:00:00Z") }),
  ];
  t.after(() => {
    for (const { host } of profiles) host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const [work, home] = profiles;

  const newest = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir });
  t.after(newest.stop);
  const listed = byId(JSON.parse((await newest.callTool("profiles_list")).content[0].text));
  assert.deepEqual(listed, [
    { id: "brave:home@example.com", browser: "Brave", label: "home@example.com", profile: "home@example.com", lastFocusedAt: "2026-11-29T10:00:00.000Z", inUse: true },
    { id: "chrome:work@example.com", browser: "Chrome", label: "work@example.com", profile: "work@example.com", lastFocusedAt: "2026-11-29T09:00:00.000Z", inUse: false },
  ]);
  assert.match((await newest.callTool("tabs_list")).content[0].text, /a tab in home@example\.com/);

  const pinned = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir, AGENT_COMPUTER_USE_PROFILE: "WORK@" });
  t.after(pinned.stop);
  assert.match((await pinned.callTool("tabs_list")).content[0].text, /a tab in work@example\.com/);
  assert.deepEqual(
    byId(JSON.parse((await pinned.callTool("profiles_list")).content[0].text)).map(({ profile, inUse }) => [profile, inUse]),
    [
      ["home@example.com", false],
      ["work@example.com", true],
    ],
  );

  const unknown = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir, AGENT_COMPUTER_USE_PROFILE: "nobody" });
  t.after(unknown.stop);
  const refused = await unknown.callTool("tabs_list");
  assert.equal(refused.isError, true);
  // The profiles are listed in the order of their host files, which are process ids, so the order varies.
  for (const expected of [/"nobody"/, /work@example\.com in Chrome/, /home@example\.com in Brave/]) assert.match(refused.content[0].text, expected);

  // An agent can move to another browser itself, with the id from profiles_list or any part of it.
  const moving = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir });
  t.after(moving.stop);
  assert.match((await moving.callTool("tabs_list")).content[0].text, /a tab in home@example\.com/);
  const switched = await moving.callTool("profile_use", { match: "Chrome:Work@example.com" });
  assert.match(switched.content[0].text, /^Now working in work@example\.com in Chrome \(id chrome:work@example\.com\)\./);
  assert.match((await moving.callTool("tabs_list")).content[0].text, /a tab in work@example\.com/);
  assert.equal(JSON.parse((await moving.callTool("profiles_list")).content[0].text).find(({ inUse }) => inUse).browser, "Chrome");
  assert.match((await moving.callTool("profile_use", { match: "chrome" })).content[0].text, /^You are already working in work@example\.com in Chrome/);
  const missing = await moving.callTool("profile_use", { match: "firefox" });
  assert.equal(missing.isError, true);
  // The profiles are listed in the order of their host files, which are process ids, so the order varies.
  for (const expected of [/"firefox"/, /chrome:work@example\.com/, /brave:home@example\.com/]) assert.match(missing.content[0].text, expected);
  assert.match((await moving.callTool("tabs_list")).content[0].text, /a tab in work@example\.com/, "a failed switch changes nothing");

  // tab_open can name the profile too. The pretend extension fails the open, saying where it landed.
  const opening = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir });
  t.after(opening.stop);
  const opened = await opening.callTool("tab_open", { url: "https://example.com", profile: "brave" });
  assert.equal(opened.isError, true);
  assert.match(opened.content[0].text, /tabs\.open reached home@example\.com/);
  const stayed = await opening.callTool("tab_open", { url: "https://example.com" });
  assert.match(stayed.content[0].text, /tabs\.open reached home@example\.com/, "and the session stays in that profile");
  const switchedBack = await opening.callTool("tab_open", { url: "https://example.com", profile: "work@" });
  assert.match(switchedBack.content[0].text, /tabs\.open reached work@example\.com/);

  // A host that is killed leaves its socket behind. The next agent clears it and uses the other.
  work.host.kill("SIGKILL");
  await new Promise((resolve) => work.host.once("exit", resolve));
  assert.equal(fs.existsSync(work.socket), true, "a killed host cannot remove its own socket");
  const afterwards = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir });
  t.after(afterwards.stop);
  assert.deepEqual(
    JSON.parse((await afterwards.callTool("profiles_list")).content[0].text).map(({ profile }) => profile),
    ["home@example.com"],
  );
  assert.equal(fs.existsSync(work.socket), false, "the stale socket was deleted");
  assert.equal(fs.existsSync(home.socket), true);
});

test("with profile switching turned off, profiles_list shows only the profile the agent is in", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const profiles = [
    await startProfile(stateDir, { profile: "work@example.com", browser: "Chrome", lastFocusedAt: 1000 }),
    await startProfile(stateDir, { profile: "home@example.com", browser: "Brave", lastFocusedAt: 2000 }),
  ];
  t.after(() => {
    for (const { host } of profiles) host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const locked = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir, AGENT_COMPUTER_USE_ALLOW_PROFILE_SWITCH: "0", AGENT_COMPUTER_USE_PROFILE: "work@" });
  t.after(locked.stop);
  const shown = JSON.parse((await locked.callTool("profiles_list")).content[0].text);
  assert.deepEqual(shown.map((entry) => [entry.profile, entry.inUse]), [["work@example.com", true]]);
  assert.match((await locked.callTool("tabs_list")).content[0].text, /a tab in work@example\.com/);

  const open = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir });
  t.after(open.stop);
  assert.equal(JSON.parse((await open.callTool("profiles_list")).content[0].text).length, 2, "with switching on, both are listed");
});

test("with switching turned off, a profile that is not connected is reported without listing the others", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const profiles = [
    await startProfile(stateDir, { profile: "work@example.com", browser: "Chrome", lastFocusedAt: 1000 }),
    await startProfile(stateDir, { profile: "home@example.com", browser: "Brave", lastFocusedAt: 2000 }),
  ];
  t.after(() => {
    for (const { host } of profiles) host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const locked = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir, AGENT_COMPUTER_USE_ALLOW_PROFILE_SWITCH: "0", AGENT_COMPUTER_USE_PROFILE: "nobody" });
  t.after(locked.stop);
  const refused = await locked.callTool("tabs_list");
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, "The profile AGENT_COMPUTER_USE_PROFILE names is not connected.");
  assert.doesNotMatch(refused.content[0].text, /example\.com|Chrome|Brave|profile_use/);
  const listed = await locked.callTool("profiles_list");
  assert.doesNotMatch(listed.content[0].text, /example\.com/, "profiles_list does not list them either");

  const open = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir, AGENT_COMPUTER_USE_PROFILE: "nobody" });
  t.after(open.stop);
  const listing = (await open.callTool("tabs_list")).content[0].text;
  for (const expected of [/work@example\.com in Chrome/, /home@example\.com in Brave/, /profile_use/]) assert.match(listing, expected);
});

test("a profile the user named is listed and chosen by that name", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const profiles = [
    await startProfile(stateDir, { profile: "", label: "Client work", browser: "Chrome", lastFocusedAt: 2000 }),
    await startProfile(stateDir, { profile: "", label: "", browser: "Chrome", lastFocusedAt: 1000 }),
  ];
  t.after(() => {
    for (const { host } of profiles) host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const client = await startMcpClient({ AGENT_COMPUTER_USE_HOME: stateDir });
  t.after(client.stop);
  const listed = JSON.parse((await client.callTool("profiles_list")).content[0].text);
  assert.equal(listed.some((entry) => entry.label === "Client work"), true);
  assert.equal(listed.map((entry) => entry.id).some((id) => id === "chrome:client-work"), true);

  const result = await client.callTool("profile_use", { match: "client" });
  assert.match(result.content[0].text, /^Now working in Client work in Chrome \(id chrome:client-work\)/);
});
