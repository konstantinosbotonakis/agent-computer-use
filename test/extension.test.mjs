import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadExtension, MANIFEST } from "./extension-harness.mjs";

const normalWindow = (id, extra = {}) => ({ id, type: "normal", focused: true, ...extra });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the identity permissions that ping uses for the email are optional, off until the user turns them on", () => {
  assert.deepEqual(MANIFEST.optional_permissions, ["identity", "identity.email"]);
  assert.ok(!MANIFEST.permissions.includes("identity"));
  assert.ok(!MANIFEST.permissions.includes("identity.email"));
});

test("ping says which profile and browser this is and when the user last used it", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], brands: ["Not A Brand", "Chromium", "Google Chrome"] });
  await settle();
  const { result } = await extension.send("ping");
  assert.equal(result.version, MANIFEST.version);
  assert.equal(result.profile, "me@example.com");
  assert.equal(result.emailShared, true);
  assert.equal(result.browser, "Chrome");
  assert.ok(Math.abs(result.lastFocusedAt - Date.now()) < 5000, "a focused window at startup counts as just used");
  assert.deepEqual(extension.calls.find(([name]) => name === "identity.getProfileUserInfo")[1], { accountStatus: "ANY" });
});

test("ping gives an empty profile when the account cannot be read, and 0 when no window is focused", async () => {
  for (const options of [{ identityFails: true }, { email: "" }]) {
    const extension = loadExtension({ windows: [], ...options });
    await settle();
    const { result } = await extension.send("ping");
    assert.equal(result.profile, "");
    assert.equal(result.lastFocusedAt, 0);
  }
  const unfocused = loadExtension({ windows: [normalWindow(1, { focused: false })] });
  await settle();
  assert.equal((await unfocused.send("ping")).result.lastFocusedAt, 0);
});

test("with the email turned off in the popup, ping does not read it and says it was not shared", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], emailGranted: false });
  await settle();
  const { result } = await extension.send("ping");
  assert.equal(result.profile, "");
  assert.equal(result.emailShared, false);
  assert.equal(extension.calls.some(([name]) => name === "identity.getProfileUserInfo"), false, "Chrome is not asked for the email");
});

test("ping names Brave, Edge, Chromium and Chrome", async () => {
  const names = async (options) => (await loadExtension(options).send("ping")).result.browser;
  assert.equal(await names({ brands: ["Chromium", "Not A Brand"], brave: {} }), "Brave");
  assert.equal(await names({ brands: ["Chromium", "Brave"] }), "Brave");
  assert.equal(await names({ brands: ["Chromium", "Microsoft Edge"] }), "Edge");
  assert.equal(await names({ userAgent: "Mozilla/5.0 Chrome/130.0 Safari/537.36 Edg/130.0" }), "Edge");
  assert.equal(await names({ brands: ["Chromium", "Not A Brand"] }), "Chromium");
  assert.equal(await names({ brands: ["Chromium", "Google Chrome"] }), "Chrome");
  assert.equal(await names({}), "Chrome", "falls back to Chrome when the browser does not say");
});

test("lastFocusedAt follows focus changes of normal windows only", async () => {
  const extension = loadExtension({ windows: [normalWindow(1, { focused: false }), { id: 2, type: "popup" }, normalWindow(3, { focused: false })] });
  await settle();
  const lastFocusedAt = async () => (await extension.send("ping")).result.lastFocusedAt;
  assert.equal(await lastFocusedAt(), 0);

  const focus = extension.listeners["windows.focus"];
  await focus(-1);
  assert.equal(await lastFocusedAt(), 0, "focus leaving Chrome is not a use");
  await focus(2);
  assert.equal(await lastFocusedAt(), 0, "a popup is not a use");
  await focus(999);
  assert.equal(await lastFocusedAt(), 0, "a window that vanished is not a use");
  await focus(3);
  assert.ok(Math.abs((await lastFocusedAt()) - Date.now()) < 5000);
});

test("tabs.open uses the last focused normal window, in the background", async () => {
  const extension = loadExtension({ windows: [normalWindow(1), normalWindow(2)] });
  const { result } = await extension.send("tabs.open", { url: "https://example.com" });
  assert.ok(result.tabId);
  assert.deepEqual(extension.calls.find(([name]) => name === "tabs.create")[1], { windowId: 2, url: "https://example.com/", active: false });
  assert.deepEqual(extension.calls.find(([name]) => name === "windows.getLastFocused")[1], { windowTypes: ["normal"] });
  assert.equal(
    extension.calls.some(([name]) => name === "windows.create"),
    false,
  );
});

test("tabs.open makes an unfocused window when there is no normal window", async () => {
  const extension = loadExtension({ windows: [{ id: 5, type: "popup" }] });
  const { result, error } = await extension.send("tabs.open", { url: "https://example.com", group: "🔎 Research", defaultColor: "green" });
  assert.equal(error, undefined);
  assert.deepEqual(extension.calls.find(([name]) => name === "windows.create")[1], { url: "https://example.com/", focused: false });
  assert.equal(
    extension.calls.some(([name]) => name === "tabs.create"),
    false,
    "the window's own first tab is used, so there is no extra blank tab",
  );
  const tab = extension.state.tabs.find((candidate) => candidate.id === result.tabId);
  assert.equal(tab.url, "https://example.com/");
  assert.deepEqual(extension.state.groups.map(({ title, color, windowId }) => [title, color, windowId]), [["🔎 Research", "green", tab.windowId]]);
});

test("a new group gets the default colour, and an agent's own colour wins over it", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  await extension.send("tabs.open", { url: "about:blank", group: "A", defaultColor: "blue" });
  await extension.send("tabs.open", { url: "about:blank", group: "B", color: "red", defaultColor: "blue" });
  await extension.send("tabs.open", { url: "about:blank", group: "C" });
  assert.deepEqual(
    extension.state.groups.map(({ title, color }) => [title, color]),
    [
      ["A", "blue"],
      ["B", "red"],
      ["C", "grey"],
    ],
    "no colour at all leaves Chrome's own choice",
  );
});

test("a group that already exists is reused and keeps its colour unless the agent passes one", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  await extension.send("tabs.open", { url: "about:blank", group: "Task", defaultColor: "blue" });
  const [group] = extension.state.groups;

  await extension.send("tabs.open", { url: "about:blank", group: "Task", defaultColor: "pink" });
  assert.equal(extension.state.groups.length, 1, "the same group was reused");
  assert.equal(group.color, "blue", "the default colour does not repaint it");
  assert.equal(extension.calls.filter(([name, , properties]) => name === "tabGroups.update" && properties.color === "pink").length, 0);

  await extension.send("tabs.open", { url: "about:blank", group: "Task", color: "orange", defaultColor: "pink" });
  assert.equal(extension.state.groups.length, 1);
  assert.equal(group.color, "orange", "an explicit colour repaints it");
});

// An agent that has opened a tab and attached the debugger to it.
async function attachedTab(extension, agent = 1) {
  const { result } = await extension.send("tabs.open", { url: "https://example.com" }, agent);
  await extension.send("tabs.attach", { tabId: result.tabId }, agent);
  return result.tabId;
}

const attachCalls = (extension) => extension.calls.filter(([name]) => name === "debugger.attach").length;

test("when the user dismisses the debugging bar, the tab is released and nothing attaches to it again", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  assert.equal(attachCalls(extension), 1);

  extension.fire.detach(tabId, "canceled_by_user");
  const released = extension.hostMessages.find((message) => message.event === "tab.released");
  assert.deepEqual(released, { agent: 1, event: "tab.released", params: { reason: "canceled_by_user", tabId } });
  assert.equal(
    extension.hostMessages.some((message) => message.event === "tab.detached"),
    false,
  );

  const command = await extension.send("cdp.send", { tabId, method: "Runtime.evaluate", params: {} });
  assert.match(command.error, /not controlled by this agent/);
  const attach = await extension.send("tabs.attach", { tabId });
  assert.match(attach.error, /not controlled by this agent/);
  assert.equal(attachCalls(extension), 1, "the debugger was not attached again");
  assert.equal((await extension.send("tabs.list")).result.tabs.find((tab) => tab.tabId === tabId).controlledByYou, false);
});

test("the user can hand the tab back by asking the agent to claim it", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  extension.fire.detach(tabId, "canceled_by_user");

  assert.equal((await extension.send("tabs.claim", { tabId })).result.tabId, tabId);
  const attach = await extension.send("tabs.attach", { tabId });
  assert.deepEqual(attach.result, { fresh: true });
  assert.equal(attachCalls(extension), 2);
});

test("other reasons for a detach are only reported, and the agent keeps the tab", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  extension.fire.detach(tabId, "replaced_with_devtools");
  assert.deepEqual(
    extension.hostMessages.find((message) => message.event === "tab.detached"),
    { agent: 1, event: "tab.detached", params: { reason: "replaced_with_devtools", tabId } },
  );
  assert.equal(extension.hostMessages.some((message) => message.event === "tab.released"), false);
  assert.deepEqual((await extension.send("tabs.attach", { tabId })).result, { fresh: true }, "it can attach again by itself");
});

const detachCalls = (extension) => extension.calls.filter(([name]) => name === "debugger.detach").length;
const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 5));

test("an agent that disconnects while its tab is opening does not get the tab, and the tab is closed", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], hold: ["create"] });
  const opening = extension.send("tabs.open", { url: "https://example.com", group: "Task" }, 3);
  await nextTurn();
  extension.disconnectAgent(3);
  extension.release("create");

  assert.match((await opening).error, /disconnected while the tab was opening.*closed/);
  assert.equal(extension.calls.filter(([name]) => name === "tabs.remove").length, 1, "the tab was closed");
  const listing = (await extension.send("tabs.list", {}, 4)).result;
  assert.equal(listing.tabs.length, 0, "and it is gone from Chrome");
  assert.deepEqual((await extension.popupStatus()).controlledTabs, [], "no one owns anything");
});

test("an agent that disconnects while claiming a tab does not get it", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], hold: ["get"] });
  extension.state.tabs.push({ id: 50, windowId: 1, url: "https://example.org" });
  const claiming = extension.send("tabs.claim", { tabId: 50 }, 3);
  await nextTurn();
  extension.disconnectAgent(3);
  extension.release("get");

  assert.match((await claiming).error, /disconnected before it could claim/);
  assert.deepEqual((await extension.popupStatus()).controlledTabs, []);
  assert.equal((await extension.send("tabs.claim", { tabId: 50 }, 4)).result.tabId, 50, "another agent can claim it");
});

test("a tab that could not join its group is closed, and the agent is told", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  extension.state.failGroup = true;
  const { error } = await extension.send("tabs.open", { url: "about:blank", group: "Task" });
  assert.match(error, /could not join the tab group "Task", so it was closed/);
  assert.deepEqual((await extension.popupStatus()).controlledTabs, []);
});

test("an attach that finishes after the agent let go of the tab detaches again and fails", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], holdAttach: true });
  const { result } = await extension.send("tabs.open", { url: "https://example.com" });
  const attaching = extension.send("tabs.attach", { tabId: result.tabId });
  await nextTurn();
  extension.disconnectAgent(1);
  extension.releaseAttach();

  assert.match((await attaching).error, /not controlled/);
  assert.equal(detachCalls(extension), 1, "the debugger was let go of, so Chrome's debugging bar goes away");
  assert.deepEqual((await extension.popupStatus()).attachedTabs, []);
});

test("a new owner is told the attach is fresh, even when the old owner's attach is the one that finished", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], holdAttach: true });
  const { result } = await extension.send("tabs.open", { url: "https://example.com" }, 1);
  const first = extension.send("tabs.attach", { tabId: result.tabId }, 1);
  await nextTurn();
  extension.disconnectAgent(1);
  assert.equal((await extension.send("tabs.claim", { tabId: result.tabId }, 2)).result.tabId, result.tabId);
  const second = extension.send("tabs.attach", { tabId: result.tabId }, 2);
  await nextTurn();
  extension.releaseAttach();

  assert.match((await first).error, /not controlled/);
  assert.deepEqual((await second).result, { fresh: true }, "the second agent has enabled no domains yet");
  assert.deepEqual((await extension.send("tabs.attach", { tabId: result.tabId }, 2)).result, { fresh: false }, "and only the first time");
});

test("a command waits for the attach, then checks the agent still owns the tab", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], holdAttach: true });
  const { result } = await extension.send("tabs.open", { url: "https://example.com" });
  const command = extension.send("cdp.send", { tabId: result.tabId, method: "Runtime.evaluate", params: {} });
  await nextTurn();
  extension.disconnectAgent(1);
  extension.releaseAttach();
  assert.match((await command).error, /not controlled/);
  assert.equal(
    extension.calls.some(([name]) => name === "debugger.sendCommand"),
    false,
  );
});

test("after the host restarts, a late answer for the old host is dropped", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], hold: ["create"] });
  const opening = extension.send("tabs.open", { url: "https://example.com" }, 1);
  await nextTurn();
  extension.listeners["host.disconnect"]();
  extension.release("create");
  await nextTurn();
  assert.deepEqual(extension.hostMessages.filter((message) => message.op !== "host.ping"), [], "nothing was sent for the old host's agent");
  assert.deepEqual((await extension.popupStatus()).controlledTabs, []);
  assert.ok(opening);
});

test("only the listed operations can be asked for, not what every object has", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  for (const op of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf", "toLocaleString", "__defineGetter__", ""]) {
    assert.equal((await extension.send(op)).error, `Unknown operation "${op}".`, JSON.stringify(op));
  }
  assert.equal((await extension.send("tabs.list")).error, undefined);
});

test("the popup says connected only after the host has answered", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  assert.deepEqual(extension.hostMessages, [{ op: "host.ping" }], "the extension asks the host if it is there");
  assert.deepEqual(await extension.popupStatus(), { hostConnected: false, hostConnecting: true, controlledTabs: [], attachedTabs: [], label: "" });

  extension.listeners["host.message"]({ op: "host.pong" });
  assert.deepEqual(await extension.popupStatus(), { hostConnected: true, hostConnecting: false, controlledTabs: [], attachedTabs: [], label: "" });

  extension.listeners["host.disconnect"]();
  assert.deepEqual(await extension.popupStatus(), { hostConnected: false, hostConnecting: false, controlledTabs: [], attachedTabs: [], label: "" });
});

test("a request from an agent also shows the host is there, for a host that does not answer pings", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  assert.equal((await extension.popupStatus()).hostConnected, false);
  await extension.send("ping");
  assert.equal((await extension.popupStatus()).hostConnected, true);
});

test("a pong that carries an agent's id is not the host's, and does not reload the extension", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], ownBuildId: "build-one" });
  const forged = await extension.send("host.pong", { buildId: "build-two" });
  assert.match(forged.error, /Unknown operation "host.pong"/);
  extension.listeners["host.message"]({ agent: 1, op: "host.pong", buildId: "build-two" });
  await nextTurn();
  assert.equal(extension.calls.filter(([name]) => name === "runtime.reload").length, 0);
  assert.equal(extension.state.storage?.reloadedForBuild, undefined);
});

// A group the user made, which an agent's tabs must stay out of.
function usersGroup(extension, title, color = "red", windowId = 1) {
  const group = { id: extension.state.nextId++, windowId, title, color };
  extension.state.groups.push(group);
  return group;
}

const joinedGroups = (extension) => extension.calls.filter(([name]) => name === "tabs.group").map(([, call]) => call.groupId);

test("an agent's tabs do not join a group the user made with the same name", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const mine = usersGroup(extension, "🔎 Research");

  await extension.send("tabs.open", { url: "about:blank", group: "🔎 Research", defaultColor: "green" });
  assert.equal(extension.state.groups.length, 2, "the agent made a group of its own");
  assert.equal(joinedGroups(extension).includes(mine.id), false);
  assert.equal(mine.color, "red", "and left the user's group alone");

  const [, theirs] = extension.state.groups;
  await extension.send("tabs.open", { url: "about:blank", group: "🔎 Research" });
  assert.deepEqual(joinedGroups(extension), [theirs.id, theirs.id], "the first tab made the agent's group, and later tabs join it");
  assert.equal(extension.state.groups.length, 2);
});

test("a title with wildcard characters is only ever an exact title", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const mine = usersGroup(extension, "Reading");
  await extension.send("tabs.open", { url: "about:blank", group: "*" });
  assert.equal(joinedGroups(extension).includes(mine.id), false);
  assert.deepEqual(extension.state.groups.map((group) => group.title), ["Reading", "*"]);
});

test("a group the user closed, or moved to another window, is not reused", async () => {
  const extension = loadExtension({ windows: [normalWindow(1), normalWindow(2, { focused: false })] });
  await extension.send("tabs.open", { url: "about:blank", group: "Task" });
  const [first] = extension.state.groups;

  extension.state.groups = [];
  extension.listeners["tabGroups.removed"](first);
  await extension.send("tabs.open", { url: "about:blank", group: "Task" });
  assert.equal(extension.state.groups.length, 1, "closing the group made a new one");

  extension.state.groups[0].windowId = 99; // dragged to another window
  await extension.send("tabs.open", { url: "about:blank", group: "Task" });
  assert.equal(extension.state.groups.length, 2, "a group in another window cannot take the tab");
});

test("two agents starting the same task together share one group", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  await Promise.all([
    extension.send("tabs.open", { url: "about:blank", group: "Shared task" }, 1),
    extension.send("tabs.open", { url: "about:blank", group: "Shared task" }, 2),
    extension.send("tabs.open", { url: "about:blank", group: "Shared task" }, 3),
  ]);
  assert.equal(extension.state.groups.length, 1);
  assert.equal(new Set(joinedGroups(extension)).size, 1, "all three tabs are in that one group");
});

const BROWSER_SOURCE = fs.readFileSync(fileURLToPath(new URL("../src/browser.mjs", import.meta.url)), "utf8");
const BACKGROUND_SOURCE = fs.readFileSync(fileURLToPath(new URL("../extension/background.js", import.meta.url)), "utf8");

// Every DevTools command that src/browser.mjs sends.
const methodsBrowserSends = () => [...new Set([...BROWSER_SOURCE.matchAll(/\bcdp\(\s*tabId,\s*"([A-Za-z.]+)"/g)].map((match) => match[1]))];

test("the extension allows exactly the DevTools commands that Browser sends", async () => {
  const sent = methodsBrowserSends();
  assert.ok(sent.length >= 15, "the scan found the calls");
  const listed = BACKGROUND_SOURCE.match(/ALLOWED_CDP_METHODS = new Set\(\[([^\]]*)\]\)/)[1].match(/"[A-Za-z.]+"/g).map((name) => name.slice(1, -1));
  assert.deepEqual([...listed].sort(), [...sent].sort());

  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  extension.state.cdpResults["Page.getNavigationHistory"] = { entries: [{ id: 1, url: "https://example.com/" }] };
  const paramsFor = { "Page.navigate": { url: "https://example.com" }, "Page.navigateToHistoryEntry": { entryId: 1 } };
  for (const method of sent) {
    const { error } = await extension.send("cdp.send", { tabId, method, params: paramsFor[method] ?? {} });
    assert.equal(error, undefined, method);
  }
});

test("other DevTools commands are refused with a clear error and never reach Chrome", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  const before = extension.calls.filter(([name]) => name === "debugger.sendCommand").length;
  for (const method of ["Network.getAllCookies", "Storage.getCookies", "Page.addScriptToEvaluateOnNewDocument", "Page.setDownloadBehavior", "Fetch.enable", "DOM.getDocument", "Target.createTarget", "Browser.close", "Runtime.evaluate ", "page.enable"]) {
    const { error } = await extension.send("cdp.send", { tabId, method, params: {} });
    assert.ok(error?.startsWith(`The DevTools command ${method} is not allowed`), `${JSON.stringify(method)}: ${error}`);
  }
  assert.equal(extension.calls.filter(([name]) => name === "debugger.sendCommand").length, before);
});

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
// Addresses that must never reach Chrome from an agent. Several are not whole addresses, which
// Chrome would read as pages of this extension, so an address that cannot be read is refused.
const REFUSED_ADDRESSES = [
  "file:///etc/passwd", "FILE:///etc/passwd", "  file:///etc/passwd", "\tfile:///etc/passwd",
  "chrome://settings", "Chrome://version", "chrome://settings/passwords",
  `chrome-extension://${EXTENSION_ID}/popup.html`, `chrome-extension://${EXTENSION_ID}:99999/popup.html`,
  "devtools://devtools/bundled/inspector.html", "view-source:https://example.com", "chrome-untrusted://terminal",
  "javascript:alert(1)", "blob:https://example.com/1", "ftp://example.com/", "filesystem:https://example.com/temporary/x", "about:srcdoc", "about:blank#x",
  "popup.html", "/popup.html", "./popup.html", "../popup.html", "//popup.html", "not a url", "", " ", "http://", ":", "https:\\\\",
];
const OPENABLE_ADDRESSES = ["https://example.com/file:///x", "http://localhost:3000/", "HTTP://EXAMPLE.COM", "about:blank", "data:text/html,hi", "https://example.com/popup.html"];

test("Page.navigate refuses every address except web pages, data: pages and about:blank", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  for (const url of REFUSED_ADDRESSES) {
    const { error } = await extension.send("cdp.send", { tabId, method: "Page.navigate", params: { url } });
    assert.match(error ?? "", /not a whole address|Agents can only open/, JSON.stringify(url));
  }
  assert.equal(extension.calls.some(([name, , method]) => name === "debugger.sendCommand" && method === "Page.navigate"), false);
  for (const url of OPENABLE_ADDRESSES) {
    assert.equal((await extension.send("cdp.send", { tabId, method: "Page.navigate", params: { url } })).error, undefined, url);
  }
  assert.match((await extension.send("cdp.send", { tabId, method: "Page.navigate", params: {} })).error, /not a whole address/, "no address at all");
});

test("tab_open refuses the same addresses, and opens nothing", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  for (const url of REFUSED_ADDRESSES.filter((address) => address.trim() !== "")) {
    assert.match((await extension.send("tabs.open", { url })).error ?? "", /not a whole address|Agents can only open/, JSON.stringify(url));
  }
  assert.equal(extension.calls.some(([name]) => name === "tabs.create" || name === "windows.create"), false);
  for (const url of OPENABLE_ADDRESSES) assert.equal((await extension.send("tabs.open", { url })).error, undefined, url);
  assert.equal((await extension.send("tabs.open", { url: "" })).error, undefined, "no address opens a blank tab");
  assert.equal(extension.calls.filter(([name]) => name === "tabs.create").at(-1)[1].url, "about:blank");
});

test("no address is refused or allowed differently when the profile has no window to open the tab in", async () => {
  const extension = loadExtension({ windows: [] });
  assert.match((await extension.send("tabs.open", { url: "popup.html" })).error, /not a whole address/);
  assert.equal(extension.calls.some(([name]) => name === "windows.create"), false, "no window was made for it either");
});

test("a tab that shows one of the extension's own pages cannot be claimed or attached to", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  for (const [id, url] of [[60, `chrome-extension://${EXTENSION_ID}/popup.html`], [61, "chrome://settings"], [62, "file:///etc/hosts"], [63, "view-source:https://example.com"]]) {
    extension.state.tabs.push({ id, windowId: 1, url });
    assert.match((await extension.send("tabs.claim", { tabId: id })).error, /agents may not control/, url);
  }
  assert.equal(extension.calls.some(([name]) => name === "debugger.attach"), false);

  // A tab that was an ordinary page when it was claimed, and has since gone somewhere else.
  const tabId = await attachedTab(extension);
  await extension.send("tabs.attach", { tabId });
  extension.fire.detach(tabId, "target_closed");
  extension.state.tabs.find((tab) => tab.id === tabId).url = `chrome-extension://${EXTENSION_ID}/popup.html`;
  const attach = await extension.send("tabs.attach", { tabId });
  assert.match(attach.error, /agents may not control/);
  assert.equal(attachCalls(extension), 1, "the debugger did not attach to it again");
});

test("tabs that are ordinary pages, blank, still opening, or showing a failed load can be controlled", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  for (const [id, url, pendingUrl] of [[70, "https://example.com/"], [71, "about:blank"], [72, ""], [73, "", "https://example.com/"], [74, "chrome-error://chromewebdata/"], [75, "data:text/html,hi"]]) {
    extension.state.tabs.push({ id, windowId: 1, url, pendingUrl });
    assert.equal((await extension.send("tabs.claim", { tabId: id })).error, undefined, url || pendingUrl || "(no address)");
  }
  extension.state.tabs.push({ id: 76, windowId: 1, url: "", pendingUrl: `chrome-extension://${EXTENSION_ID}/popup.html` });
  assert.match((await extension.send("tabs.claim", { tabId: 76 })).error, /agents may not control/, "a page that is still loading counts by where it is going");
});

test("a tab that navigates to a page agents may not control is released, and the debugger let go of", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  const navigated = (url, extra = {}) => extension.fire.event(tabId, "Page.frameNavigated", { frame: { id: "main", loaderId: "L", url, ...extra } });

  navigated("https://example.com/next");
  navigated("chrome-error://chromewebdata/"); // a failed load is shown, and the agent can see why
  navigated(`chrome-extension://${EXTENSION_ID}/popup.html`, { parentId: "main" }); // an iframe is not the tab
  assert.deepEqual(extension.hostMessages.filter((message) => message.event === "tab.released"), []);
  assert.equal(detachCalls(extension), 0);

  const before = extension.hostMessages.length;
  navigated(`chrome-extension://${EXTENSION_ID}/popup.html`);
  assert.deepEqual(extension.hostMessages.slice(before).map((message) => message.event), ["tab.released"], "the event itself is not passed on, only the release");
  assert.deepEqual(extension.hostMessages.find((message) => message.event === "tab.released"), { agent: 1, event: "tab.released", params: { reason: "blocked_address", tabId } });
  assert.equal(detachCalls(extension), 1);
  assert.match((await extension.send("cdp.send", { tabId, method: "Runtime.evaluate", params: {} })).error, /not controlled by this agent/);
});

test("every browser page and file the tab might be taken to releases it", async () => {
  for (const url of ["chrome://settings", "file:///etc/passwd", "view-source:https://example.com", "devtools://devtools/x", "javascript:void(0)", "blob:https://example.com/1", "popup.html"]) {
    const extension = loadExtension({ windows: [normalWindow(1)] });
    const tabId = await attachedTab(extension);
    extension.fire.event(tabId, "Page.frameNavigated", { frame: { id: "main", loaderId: "L", url } });
    assert.equal(extension.hostMessages.some((message) => message.event === "tab.released"), true, url);
  }
});

test("navigating by history is limited to entries agents may go to", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  extension.state.cdpResults["Page.getNavigationHistory"] = {
    currentIndex: 2,
    entries: [
      { id: 1, url: "https://example.com/" },
      { id: 2, url: "chrome://settings/" },
      { id: 3, url: `chrome-extension://${EXTENSION_ID}/popup.html` },
      { id: 4, url: "https://example.com/other" },
    ],
  };
  const go = (entryId) => extension.send("cdp.send", { tabId, method: "Page.navigateToHistoryEntry", params: { entryId } });
  assert.match((await go(2)).error, /not a page that agents may go to/);
  assert.match((await go(3)).error, /not a page that agents may go to/);
  assert.match((await go(99)).error, /not a page that agents may go to/, "an entry that is not in the history");
  assert.equal((await go(1)).error, undefined);
  assert.equal((await go(4)).error, undefined);
  const sent = extension.calls.filter(([name, , method]) => name === "debugger.sendCommand" && method === "Page.navigateToHistoryEntry");
  assert.deepEqual(sent.map(([, , , params]) => params.entryId), [1, 4], "only the allowed entries reached Chrome");
});

const navigated = (extension) => extension.calls.filter(([name, , method]) => name === "debugger.sendCommand" && method === "Page.navigate");

test("Chrome is given the canonical form of an address, the one the check read", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  for (const [given, canonical] of [["HTTP://EXAMPLE.COM", "http://example.com/"], ["  https://example.com/a b ", "https://example.com/a%20b"], ["\thttps://Example.COM:443/x", "https://example.com/x"], ["https://example.com/‮", "https://example.com/%E2%80%AE"], ["about:blank", "about:blank"]]) {
    await extension.send("tabs.open", { url: given });
    assert.equal(extension.calls.filter(([name]) => name === "tabs.create").at(-1)[1].url, canonical, JSON.stringify(given));
  }
  const tabId = await attachedTab(extension);
  await extension.send("cdp.send", { tabId, method: "Page.navigate", params: { url: " HTTPS://Example.com/Path ", referrer: "https://example.org/" } });
  assert.deepEqual(navigated(extension).at(-1)[3], { url: "https://example.com/Path", referrer: "https://example.org/" }, "the other parameters go as they were");

  const noWindow = loadExtension({ windows: [] });
  await noWindow.send("tabs.open", { url: "HTTP://EXAMPLE.COM" });
  assert.equal(noWindow.calls.find(([name]) => name === "windows.create")[1].url, "http://example.com/");
});

test("parameters that would give an agent a script on every load, or every origin, are refused", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  const send = (method, params) => extension.send("cdp.send", { tabId, method, params });
  assert.match((await send("Page.reload", { scriptToEvaluateOnLoad: "alert(1)" })).error, /parameter scriptToEvaluateOnLoad of Page\.reload is not allowed/);
  assert.match((await send("Page.reload", { scriptToEvaluateOnLoad: "" })).error, /not allowed/, "even an empty one");
  for (const name of ["grantUniveralAccess", "grantUniversalAccess"]) {
    assert.match((await send("Page.createIsolatedWorld", { frameId: "F", worldName: "w", [name]: true })).error, new RegExp(`parameter ${name} of Page\\.createIsolatedWorld is not allowed`));
    assert.match((await send("Page.createIsolatedWorld", { frameId: "F", worldName: "w", [name]: false })).error, /not allowed/);
  }
  assert.equal((await send("Page.reload", { ignoreCache: true })).error, undefined);
  assert.equal((await send("Page.reload", undefined)).error, undefined);
  assert.equal((await send("Page.createIsolatedWorld", { frameId: "F", worldName: "agent-computer-use" })).error, undefined);
  const reloads = extension.calls.filter(([name, , method]) => name === "debugger.sendCommand" && ["Page.reload", "Page.createIsolatedWorld"].includes(method));
  assert.equal(reloads.length, 3, "only the allowed forms reached Chrome");
});

test("a command is refused when the tab has moved to a page agents may not control, though no event said so yet", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  const tab = extension.state.tabs.find((candidate) => candidate.id === tabId);
  const sent = () => extension.calls.filter(([name]) => name === "debugger.sendCommand").length;
  assert.equal((await extension.send("cdp.send", { tabId, method: "Runtime.evaluate", params: {} })).error, undefined);
  const before = sent();

  tab.url = `chrome-extension://${EXTENSION_ID}/popup.html`; // a script set the address, and Chrome's event is late
  assert.match((await extension.send("cdp.send", { tabId, method: "Runtime.evaluate", params: {} })).error, /agents may not control/);
  tab.url = "https://example.com/";
  tab.pendingUrl = "chrome://settings"; // on its way there
  assert.match((await extension.send("cdp.send", { tabId, method: "Runtime.evaluate", params: {} })).error, /agents may not control/);
  assert.equal(sent(), before, "nothing reached Chrome");

  tab.pendingUrl = "";
  assert.equal((await extension.send("cdp.send", { tabId, method: "Runtime.evaluate", params: {} })).error, undefined);
});

const updates = (extension) => extension.calls.filter(([name]) => name === "tabs.update").map(([, id, properties]) => [id, properties]);

test("tabs an agent opens are kept from being discarded, and tabs it claims are left as they are", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const { result } = await extension.send("tabs.open", { url: "https://example.com" });
  assert.deepEqual(updates(extension), [[result.tabId, { autoDiscardable: false }]]);

  extension.state.tabs.push({ id: 50, windowId: 1, url: "https://example.org" });
  await extension.send("tabs.claim", { tabId: 50 });
  assert.equal(updates(extension).length, 1, "the user's own tab was not changed");
});

test("a tab still opens when Chrome refuses to change its discard setting", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  extension.state.failUpdate = true;
  assert.ok((await extension.send("tabs.open", { url: "https://example.com", group: "Task" })).result.tabId);
});

test("a tab the agent lets go of can be discarded by Chrome again", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const first = (await extension.send("tabs.open", { url: "https://example.com" }, 1)).result.tabId;
  const second = (await extension.send("tabs.open", { url: "https://example.com/two" }, 2)).result.tabId;
  const third = (await extension.send("tabs.open", { url: "https://example.com/three" }, 3)).result.tabId;
  const puts = () => updates(extension).filter(([, properties]) => properties.autoDiscardable === true).map(([id]) => id);
  assert.deepEqual(puts(), []);

  extension.disconnectAgent(1); // the agent goes away
  assert.deepEqual(puts(), [first]);
  await new Promise((resolve) => extension.listeners.popup({ type: "release-all" }, {}, resolve)); // the user lets go of the rest
  assert.deepEqual(puts().sort(), [first, second, third].sort());
});

test("closing a tab, or the user closing it, has no setting to put back", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const closed = (await extension.send("tabs.open", { url: "https://example.com" })).result.tabId;
  const byUser = (await extension.send("tabs.open", { url: "https://example.com/two" })).result.tabId;
  await extension.send("tabs.close", { tabId: closed });
  extension.fire.tabRemoved(byUser);
  extension.disconnectAgent(1);
  assert.deepEqual(updates(extension).filter(([, properties]) => properties.autoDiscardable === true), []);
});

test("a tab the user let the agent claim is never marked, so there is nothing to put back", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  extension.state.tabs.push({ id: 50, windowId: 1, url: "https://example.org" });
  await extension.send("tabs.claim", { tabId: 50 });
  extension.disconnectAgent(1);
  assert.deepEqual(updates(extension), []);
});

test("when the host goes away every tab is released, and put back", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = (await extension.send("tabs.open", { url: "https://example.com" })).result.tabId;
  extension.listeners["host.disconnect"]();
  assert.deepEqual(updates(extension).at(-1), [tabId, { autoDiscardable: true }]);
});

const cdpEvents = (extension) => extension.hostMessages.filter((message) => message.event === "cdp.event").map((message) => ({ method: message.params.method, params: message.params.params }));

test("events Browser does not use are dropped before they reach the host", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  for (const method of ["Network.dataReceived", "Network.loadingFinished", "Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Page.lifecycleEvent", "Page.frameResized", "Page.frameAttached", "Runtime.executionContextDestroyed", "Page.domContentEventFired", "Log.somethingNew"]) {
    extension.fire.event(tabId, method, { big: "x".repeat(1000) });
  }
  assert.deepEqual(cdpEvents(extension), []);
});

test("events Browser uses are cut down to the fields it reads", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  const headers = Object.fromEntries(Array.from({ length: 50 }, (_, number) => [`x-header-${number}`, "v".repeat(200)]));
  extension.fire.event(tabId, "Network.requestWillBeSent", {
    requestId: "r1",
    type: "XHR",
    frameId: "F",
    loaderId: "l",
    request: { method: "POST", url: "https://example.com/api", headers, postData: "p".repeat(100_000) },
    initiator: { type: "script", stack: { callFrames: Array.from({ length: 100 }, () => ({ url: "u", functionName: "f" })) } },
  });
  extension.fire.event(tabId, "Network.responseReceived", { requestId: "r1", response: { status: 204, url: "x", headers, mimeType: "text/plain", timing: { a: 1 } } });
  extension.fire.event(tabId, "Network.loadingFailed", { requestId: "r2", errorText: "net::ERR_FAILED", canceled: false, timestamp: 1, type: "XHR" });
  extension.fire.event(tabId, "Runtime.consoleAPICalled", {
    type: "log",
    args: [{ type: "string", value: "hello", objectId: "o1" }, { type: "object", description: "Object", preview: { properties: Array.from({ length: 100 }, () => ({})) }, objectId: "o2" }],
    executionContextId: 3,
    timestamp: 1,
    stackTrace: { callFrames: [{ url: "https://example.com/app.js", lineNumber: 9, columnNumber: 1, functionName: "a", scriptId: "1" }, { url: "other", lineNumber: 1 }] },
  });
  extension.fire.event(tabId, "Log.entryAdded", { entry: { source: "network", level: "error", text: "boom", url: "https://example.com/x", timestamp: 1, networkRequestId: "r" } });
  extension.fire.event(tabId, "Page.frameNavigated", { frame: { id: "F", parentId: undefined, loaderId: "L", url: "https://example.com", securityOrigin: "o", mimeType: "text/html" }, type: "Navigation" });
  extension.fire.event(tabId, "Page.navigatedWithinDocument", { frameId: "F", url: "https://example.com/#x", navigationType: "fragment" });
  extension.fire.event(tabId, "Page.javascriptDialogOpening", { url: "u", message: "Hi", type: "alert", hasBrowserHandler: true, defaultPrompt: "" });
  extension.fire.event(tabId, "Page.frameStartedLoading", { frameId: "F" });
  extension.fire.event(tabId, "Page.frameStoppedLoading", { frameId: "F" });
  extension.fire.event(tabId, "Page.loadEventFired", { timestamp: 1 });
  extension.fire.event(tabId, "Page.javascriptDialogClosed", { result: true, userInput: "" });
  extension.fire.event(tabId, "Runtime.exceptionThrown", { timestamp: 1, exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 4, columnNumber: 2, url: "https://example.com/app.js", scriptId: "1", stackTrace: { callFrames: [] }, exception: { type: "object", description: "Error: bad\n  at x", objectId: "e" } } });
  extension.fire.event(tabId, "Runtime.executionContextsCleared", {});
  extension.fire.event(tabId, "Runtime.executionContextCreated", { context: { id: 4, origin: "https://example.com", name: "", uniqueId: "u", auxData: { isDefault: true, type: "default", frameId: "F" } } });
  const dragData = { items: [{ mimeType: "text/plain", data: "card 1" }], dragOperationsMask: 1 };
  extension.fire.event(tabId, "Input.dragIntercepted", { data: dragData });
  extension.fire.event(tabId, "Page.downloadWillBegin", { frameId: "F", guid: "g1", url: "https://example.com/report.pdf", suggestedFilename: "report.pdf" });
  extension.fire.event(tabId, "Page.downloadProgress", { guid: "g1", totalBytes: 10, receivedBytes: 10, state: "completed" });

  const byMethod = Object.fromEntries(cdpEvents(extension).map(({ method, params }) => [method, params]));
  assert.deepEqual(byMethod["Network.requestWillBeSent"], { requestId: "r1", type: "XHR", frameId: "F", request: { method: "POST", url: "https://example.com/api" } });
  assert.deepEqual(byMethod["Network.responseReceived"], { requestId: "r1", response: { status: 204 } });
  assert.deepEqual(byMethod["Network.loadingFailed"], { requestId: "r2", canceled: false, errorText: "net::ERR_FAILED" });
  assert.deepEqual(byMethod["Runtime.consoleAPICalled"], {
    type: "log",
    args: [{ type: "string", value: "hello" }, { type: "object", description: "Object" }],
    stackTrace: { callFrames: [{ url: "https://example.com/app.js", lineNumber: 9 }] },
  });
  assert.deepEqual(byMethod["Log.entryAdded"], { entry: { level: "error", text: "boom", url: "https://example.com/x" } });
  assert.deepEqual(byMethod["Page.frameNavigated"], { frame: { id: "F", loaderId: "L", url: "https://example.com" }, type: "Navigation" });
  assert.deepEqual(byMethod["Page.navigatedWithinDocument"], { frameId: "F", url: "https://example.com/#x" });
  assert.deepEqual(byMethod["Input.dragIntercepted"], { data: dragData });
  assert.deepEqual(byMethod["Page.downloadWillBegin"], { guid: "g1", url: "https://example.com/report.pdf", suggestedFilename: "report.pdf" });
  assert.deepEqual(byMethod["Page.downloadProgress"], { guid: "g1", totalBytes: 10, receivedBytes: 10, state: "completed" });
  assert.deepEqual(byMethod["Page.javascriptDialogOpening"], { url: "u", type: "alert", message: "Hi", defaultPrompt: "" });
  assert.deepEqual(byMethod["Page.frameStartedLoading"], { frameId: "F" });
  assert.deepEqual(byMethod["Page.frameStoppedLoading"], { frameId: "F" });
  assert.deepEqual(byMethod["Page.loadEventFired"], {});
  assert.deepEqual(byMethod["Page.javascriptDialogClosed"], {});
  assert.deepEqual(byMethod["Runtime.exceptionThrown"], { exceptionDetails: { text: "Uncaught", lineNumber: 4, url: "https://example.com/app.js", exception: { description: "Error: bad\n  at x" } } });
  assert.deepEqual(byMethod["Runtime.executionContextsCleared"], {});
  assert.deepEqual(byMethod["Runtime.executionContextCreated"], { context: { id: 4, auxData: { frameId: "F", isDefault: true } } });
  assert.ok(JSON.stringify(cdpEvents(extension)).length < 3000, "the 100 KB of post data and the headers did not travel");
});

test("a drag that holds more than one message to Chrome can carry keeps the formats that fit", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  const plain = { mimeType: "text/plain", data: "card-7" };
  extension.fire.event(tabId, "Input.dragIntercepted", { data: { items: [{ mimeType: "text/html", data: "é".repeat(500_000) }, plain], dragOperationsMask: 1 } });
  assert.deepEqual(cdpEvents(extension).at(-1).params, { data: { items: [plain], dragOperationsMask: 1 } }, "500,000 characters of é are a megabyte");
});

test("a very long console message or address is clipped before it travels", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  extension.fire.event(tabId, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "z".repeat(5_000_000) }] });
  extension.fire.event(tabId, "Network.requestWillBeSent", { requestId: "r", request: { method: "GET", url: "data:text/plain," + "a".repeat(2_000_000) } });
  const [{ params: log }, { params: request }] = cdpEvents(extension);
  assert.equal(log.args[0].value.length, 10_000);
  assert.equal(request.request.url.length, 2000);
});

test("the extension forwards exactly the events that Browser handles", () => {
  const handled = [...new Set([...BROWSER_SOURCE.matchAll(/case "([A-Z][A-Za-z]*\.[A-Za-z]+)":/g)].map((match) => match[1]))];
  assert.ok(handled.length >= 12, "the scan found the handled events");
  const block = BACKGROUND_SOURCE.slice(BACKGROUND_SOURCE.indexOf("const EVENT_FILTERS = {"));
  const forwarded = [...block.slice(0, block.indexOf("\n};")).matchAll(/^ {2}"([A-Z][A-Za-z]*\.[A-Za-z]+)":/gm)].map((match) => match[1]);
  assert.deepEqual([...forwarded].sort(), [...handled].sort());
});

test("an event named like something every object has is dropped, not run", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const tabId = await attachedTab(extension);
  for (const method of ["constructor", "toString", "__proto__", "hasOwnProperty"]) extension.fire.event(tabId, method, {});
  assert.deepEqual(cdpEvents(extension), []);
});

const popupMessage = (extension, message) => new Promise((resolve) => extension.listeners.popup(message, {}, (response) => resolve(JSON.parse(JSON.stringify(response)))));

test("the user can name the profile in the popup, and agents see the name", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  assert.equal((await extension.send("ping")).result.label, "");
  assert.equal((await extension.popupStatus()).label, "");

  assert.deepEqual(await popupMessage(extension, { type: "set-label", label: "  Work   profile \n" }), { label: "Work profile" });
  assert.equal((await extension.send("ping")).result.label, "Work profile");
  assert.equal((await extension.popupStatus()).label, "Work profile");
  assert.equal(extension.state.storage.profileLabel, "Work profile");
});

test("a profile name is kept short, and an empty name removes it", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const { label } = await popupMessage(extension, { type: "set-label", label: "n".repeat(500) });
  assert.equal(label.length, 60);
  assert.deepEqual(await popupMessage(extension, { type: "set-label", label: "   " }), { label: "" });
  assert.equal("profileLabel" in extension.state.storage, false);
  assert.equal((await extension.send("ping")).result.label, "");
});

test("ping still works when the extension cannot read its storage", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  extension.state.storageFails = true;
  assert.equal((await extension.send("ping")).result.label, "");
});

test("the manifest asks for the storage permission that the profile name needs", () => {
  assert.ok(MANIFEST.permissions.includes("storage"));
});

test("ping carries a random token that stays the same, and the extension's own id", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  const first = (await extension.send("ping")).result;
  assert.match(first.profileToken, /^[0-9a-f-]{36}$/);
  assert.equal(first.extensionId, "abcdefghijklmnopabcdefghijklmnop");
  assert.equal((await extension.send("ping")).result.profileToken, first.profileToken, "the same each time");
  assert.equal(extension.state.storage.profileToken, first.profileToken, "kept in this profile's storage");

  const other = loadExtension({ windows: [normalWindow(1)] });
  assert.notEqual((await other.send("ping")).result.profileToken, first.profileToken, "and different in another profile");
});

test("a token that was already kept is used again, and two pings at once make only one", async () => {
  const kept = loadExtension({ windows: [normalWindow(1)] });
  kept.state.storage.profileToken = "kept-token";
  assert.equal((await kept.send("ping")).result.profileToken, "kept-token");

  const racing = loadExtension({ windows: [normalWindow(1)] });
  const [a, b] = await Promise.all([racing.send("ping"), racing.send("ping")]);
  assert.equal(a.result.profileToken, b.result.profileToken);
});

test("without readable storage, ping says no token and the host goes without a profile name", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)] });
  extension.state.storageFails = true;
  assert.equal((await extension.send("ping")).result.profileToken, "");
});

const reloads = (extension) => extension.calls.filter(([name]) => name === "runtime.reload").length;
const pong = async (extension, buildId) => {
  extension.listeners["host.message"]({ op: "host.pong", buildId });
  await nextTurn();
};

test("the extension reloads itself when the host reports another build, once for each build", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], ownBuildId: "build-one" });
  await pong(extension, "build-one");
  assert.equal(reloads(extension), 0, "the same build needs nothing");

  await pong(extension, "build-two");
  assert.equal(reloads(extension), 1);
  assert.equal(extension.state.storage.reloadedForBuild, "build-two");

  await pong(extension, "build-two");
  await pong(extension, "build-two");
  assert.equal(reloads(extension), 1, "it has reloaded for that build already, so a mismatch that stays does not loop");

  await pong(extension, "build-three");
  assert.equal(reloads(extension), 2, "a later install reloads it again");
});

test("a reload that already happened for this build is remembered across restarts of the extension", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], ownBuildId: "build-one" });
  extension.state.storage.reloadedForBuild = "build-two";
  await pong(extension, "build-two");
  assert.equal(reloads(extension), 0);
});

test("the extension does not reload when it has no build id, or the host has none", async () => {
  const unpacked = loadExtension({ windows: [normalWindow(1)], ownBuildId: "" });
  await pong(unpacked, "build-two");
  assert.equal(reloads(unpacked), 0, "an extension loaded from a checkout, or from the store, has no build id");

  const oldHost = loadExtension({ windows: [normalWindow(1)], ownBuildId: "build-one" });
  await pong(oldHost, undefined);
  await pong(oldHost, "");
  assert.equal(reloads(oldHost), 0, "a host from before build ids says nothing");
});

test("the extension does not reload when it cannot keep a note that it did", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], ownBuildId: "build-one" });
  extension.state.storageFails = true;
  await pong(extension, "build-two");
  assert.equal(reloads(extension), 0);
});

test("the extension asks the host again every minute, so an install is noticed, and stops when the host goes", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], ownBuildId: "build-one" });
  const pings = () => extension.hostMessages.filter((message) => message.op === "host.ping").length;
  assert.equal(pings(), 1);
  extension.fireTimers(60_000);
  assert.equal(pings(), 2);
  extension.fireTimers(60_000);
  assert.equal(pings(), 3);

  extension.listeners["host.disconnect"]();
  extension.fireTimers(60_000);
  assert.equal(pings(), 3, "no more pings after the host has gone");
});
