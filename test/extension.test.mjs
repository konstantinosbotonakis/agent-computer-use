import assert from "node:assert/strict";
import { test } from "node:test";
import { loadExtension, MANIFEST } from "./extension-harness.mjs";

const normalWindow = (id, extra = {}) => ({ id, type: "normal", focused: true, ...extra });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the manifest asks for the identity permissions that ping needs", () => {
  assert.ok(MANIFEST.permissions.includes("identity"));
  assert.ok(MANIFEST.permissions.includes("identity.email"));
});

test("ping says which profile and browser this is and when the user last used it", async () => {
  const extension = loadExtension({ windows: [normalWindow(1)], brands: ["Not A Brand", "Chromium", "Google Chrome"] });
  await settle();
  const { result } = await extension.send("ping");
  assert.equal(result.version, MANIFEST.version);
  assert.equal(result.profile, "me@example.com");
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
  assert.deepEqual(extension.calls.find(([name]) => name === "tabs.create")[1], { windowId: 2, url: "https://example.com", active: false });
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
  assert.deepEqual(extension.calls.find(([name]) => name === "windows.create")[1], { url: "https://example.com", focused: false });
  assert.equal(
    extension.calls.some(([name]) => name === "tabs.create"),
    false,
    "the window's own first tab is used, so there is no extra blank tab",
  );
  const tab = extension.state.tabs.find((candidate) => candidate.id === result.tabId);
  assert.equal(tab.url, "https://example.com");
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
  assert.deepEqual(await extension.popupStatus(), { hostConnected: false, hostConnecting: true, controlledTabs: [], attachedTabs: [] });

  extension.listeners["host.message"]({ op: "host.pong" });
  assert.deepEqual(await extension.popupStatus(), { hostConnected: true, hostConnecting: false, controlledTabs: [], attachedTabs: [] });

  extension.listeners["host.disconnect"]();
  assert.deepEqual(await extension.popupStatus(), { hostConnected: false, hostConnecting: false, controlledTabs: [], attachedTabs: [] });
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
