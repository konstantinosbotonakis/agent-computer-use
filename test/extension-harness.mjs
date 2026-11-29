import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// The idle detach timers last two minutes, and must not keep the test process running.
const unrefTimeout = (callback, delay, ...args) => setTimeout(callback, delay, ...args).unref();

const BACKGROUND = fileURLToPath(new URL("../extension/background.js", import.meta.url));
export const MANIFEST = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../extension/manifest.json", import.meta.url)), "utf8"));

// Runs extension/background.js against a small fake of the chrome.* API, and plays the native
// host: send() delivers a request and resolves with the extension's answer.
export function loadExtension({ windows = [], email = "me@example.com", identityFails = false, brands, userAgent = "Mozilla/5.0 Chrome/130", brave, holdAttach = false, hold = [] } = {}) {
  const calls = [];
  // Objects made inside the extension's context have another Object prototype, so copy them.
  const record = (...call) => calls.push(JSON.parse(JSON.stringify(call)));
  const listeners = {};
  const hostMessages = [];
  const state = { windows: [...windows], tabs: [], groups: [], nextId: 100, cdpResults: {}, storage: {} };
  const attachGates = [];
  // hold: ["create", "get"] makes tabs.create and tabs.get wait until the test calls release(name).
  const gates = {};
  // After the first release, that call no longer waits.
  const released = new Set();
  const wait = (name) => (hold.includes(name) && !released.has(name) ? new Promise((resolve) => (gates[name] ??= []).push(resolve)) : undefined);
  const event = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
  const pending = new Map();
  const port = {
    onMessage: event("host.message"),
    onDisconnect: event("host.disconnect"),
    postMessage: (original) => {
      const message = JSON.parse(JSON.stringify(original));
      hostMessages.push(message);
      pending.get(message.id)?.(message);
    },
  };
  const chrome = {
    runtime: {
      connectNative: () => port,
      id: "abcdefghijklmnopabcdefghijklmnop",
      getManifest: () => MANIFEST,
      onStartup: event("startup"),
      onInstalled: event("installed"),
      onMessage: event("popup"),
    },
    storage: {
      local: {
        get: async (keys) => {
          if (state.storageFails) throw new Error("storage unavailable");
          return Object.fromEntries([].concat(keys).filter((key) => key in state.storage).map((key) => [key, state.storage[key]]));
        },
        set: async (items) => Object.assign(state.storage, JSON.parse(JSON.stringify(items))),
        remove: async (keys) => [].concat(keys).forEach((key) => delete state.storage[key]),
      },
    },
    identity: {
      getProfileUserInfo: async (options) => {
        record("identity.getProfileUserInfo", options);
        if (identityFails) throw new Error("no identity permission");
        return { email, id: "1" };
      },
    },
    debugger: {
      onEvent: event("debugger.event"),
      onDetach: event("debugger.detach"),
      // With holdAttach, an attach waits until the test calls releaseAttach().
      attach: async (target, version) => {
        record("debugger.attach", target, version);
        if (holdAttach) await new Promise((resolve) => attachGates.push(resolve));
      },
      detach: async (target) => {
        record("debugger.detach", target);
      },
      sendCommand: async (target, method, params) => {
        record("debugger.sendCommand", target, method, params);
        return state.cdpResults[method] ?? {};
      },
    },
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
      get: async (id) => {
        await wait("get");
        const found = state.tabs.find((tab) => tab.id === id);
        if (!found) throw new Error("No tab with id: " + id);
        return found;
      },
      query: async ({ windowId } = {}) => state.tabs.filter((tab) => windowId === undefined || tab.windowId === windowId),
      remove: async (id) => {
        record("tabs.remove", id);
        state.tabs = state.tabs.filter((tab) => tab.id !== id);
      },
      update: async (id, properties) => {
        record("tabs.update", id, properties);
        if (state.failUpdate) throw new Error("Tabs cannot be edited right now");
        Object.assign(await chrome.tabs.get(id), properties);
      },
      create: async (options) => {
        record("tabs.create", options);
        await wait("create");
        const tab = { id: state.nextId++, windowId: options.windowId, url: options.url };
        state.tabs.push(tab);
        return tab;
      },
      group: async ({ groupId, tabIds, createProperties }) => {
        if (state.failGroup) throw new Error("Tabs cannot be edited right now");
        const id = groupId ?? state.nextId++;
        if (groupId === undefined) state.groups.push({ id, windowId: createProperties.windowId, title: "", color: "grey" });
        record("tabs.group", { groupId: id, tabIds });
        return id;
      },
    },
    tabGroups: {
      onRemoved: event("tabGroups.removed"),
      get: async (id) => {
        const found = state.groups.find((group) => group.id === id);
        if (!found) throw new Error("No group with id: " + id);
        return found;
      },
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
  vm.runInNewContext(fs.readFileSync(BACKGROUND, "utf8"), { chrome, navigator, console, setTimeout: unrefTimeout, clearTimeout, Date, URL, crypto: globalThis.crypto }, { filename: BACKGROUND });

  let nextId = 1;
  return {
    state,
    calls,
    listeners,
    hostMessages,
    // Sends a request as an agent (agent 1 unless told otherwise) and resolves with the answer.
    send: (op, params = {}, agent = 1) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        listeners["host.message"]({ agent, id, op, params });
      }),
    // What the host tells the extension when an agent's connection to it closes.
    disconnectAgent: (agent) => listeners["host.message"]({ op: "agent.disconnected", agent }),
    release: (name) => {
      released.add(name);
      (gates[name] ?? []).splice(0).forEach((resolve) => resolve());
    },
    releaseAttach: () => attachGates.splice(0).forEach((resolve) => resolve()),
    fire: {
      detach: (tabId, reason) => listeners["debugger.detach"]({ tabId }, reason),
      event: (tabId, method, params) => listeners["debugger.event"]({ tabId }, method, params),
      tabRemoved: (tabId) => listeners["tabs.removed"](tabId),
    },
    // What the popup would show.
    popupStatus: () => new Promise((resolve) => listeners.popup({ type: "status" }, {}, (status) => resolve(JSON.parse(JSON.stringify(status))))),
  };
}

