import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const BACKGROUND = fileURLToPath(new URL("../extension/background.js", import.meta.url));
const MANIFEST = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../extension/manifest.json", import.meta.url)), "utf8"));

// Runs extension/background.js against a small fake of the chrome.* API, and plays the native
// host: send() delivers a request and resolves with the extension's answer.
function loadExtension({ windows = [] } = {}) {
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
    debugger: { onEvent: event("debugger.event"), onDetach: event("debugger.detach") },
    windows: {
      WINDOW_ID_NONE: -1,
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
  vm.runInNewContext(fs.readFileSync(BACKGROUND, "utf8"), { chrome, console, setTimeout, clearTimeout, Date }, { filename: BACKGROUND });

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
