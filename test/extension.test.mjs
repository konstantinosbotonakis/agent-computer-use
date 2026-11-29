import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const BACKGROUND = fileURLToPath(new URL("../extension/background.js", import.meta.url));
const MANIFEST = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../extension/manifest.json", import.meta.url)), "utf8"));

// Runs extension/background.js against a small fake of the chrome.* API, and plays the native
// host: send() delivers a request and resolves with the extension's answer.
function loadExtension({ windows = [], email = "me@example.com", identityFails = false, brands, userAgent = "Mozilla/5.0 Chrome/130", brave } = {}) {
  const calls = [];
  // Objects made inside the extension's context have another Object prototype, so copy them.
  const record = (...call) => calls.push(JSON.parse(JSON.stringify(call)));
  const listeners = {};
  const hostMessages = [];
  const state = { windows: [...windows], tabs: [], groups: [], nextId: 100 };
  const event = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
  const pending = new Map();
  const port = {
    onMessage: event("host.message"),
    onDisconnect: event("host.disconnect"),
    postMessage: (message) => {
      hostMessages.push(message);
      pending.get(message.id)?.(message);
    },
  };
  const chrome = {
    runtime: {
      connectNative: () => port,
      getManifest: () => MANIFEST,
      onStartup: event("startup"),
      onInstalled: event("installed"),
      onMessage: event("popup"),
    },
    identity: {
      getProfileUserInfo: async (options) => {
        record("identity.getProfileUserInfo", options);
        if (identityFails) throw new Error("no identity permission");
        return { email, id: "1" };
      },
    },
    debugger: { onEvent: event("debugger.event"), onDetach: event("debugger.detach") },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: event("windows.focus"),
      getLastFocused: async (options) => {
        record("windows.getLastFocused", options);
        const found = [...state.windows].reverse().find((window) => window.type === "normal");
        if (!found) throw new Error("No last-focused window");
        return found;
      },
      get: async (id) => {
        const found = state.windows.find((window) => window.id === id);
        if (!found) throw new Error("No window with id " + id);
        return found;
      },
      create: async (options) => {
        record("windows.create", options);
        const window = { id: state.nextId++, type: "normal", focused: false };
        const tab = { id: state.nextId++, windowId: window.id, url: options.url };
        state.windows.push(window);
        state.tabs.push(tab);
        return { ...window, tabs: [tab] };
      },
    },
    tabs: {
      onRemoved: event("tabs.removed"),
      create: async (options) => {
        record("tabs.create", options);
        const tab = { id: state.nextId++, windowId: options.windowId, url: options.url };
        state.tabs.push(tab);
        return tab;
      },
      group: async ({ groupId, tabIds, createProperties }) => {
        const id = groupId ?? state.nextId++;
        if (groupId === undefined) state.groups.push({ id, windowId: createProperties.windowId, title: "", color: "grey" });
        record("tabs.group", { groupId: id, tabIds });
        return id;
      },
    },
    tabGroups: {
      query: async ({ windowId, title }) => state.groups.filter((group) => group.windowId === windowId && group.title === title),
      update: async (id, properties) => {
        record("tabGroups.update", id, properties);
        Object.assign(
          state.groups.find((group) => group.id === id),
          properties,
        );
      },
    },
  };
  const navigator = { userAgent, userAgentData: brands ? { brands: brands.map((brand) => ({ brand })) } : undefined, brave };
  vm.runInNewContext(fs.readFileSync(BACKGROUND, "utf8"), { chrome, navigator, console, setTimeout, clearTimeout, Date }, { filename: BACKGROUND });

  let nextId = 1;
  return {
    state,
    calls,
    listeners,
    send: (op, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        listeners["host.message"]({ agent: 1, id, op, params });
      }),
  };
}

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
