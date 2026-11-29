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
