import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";


const BACKGROUND = fileURLToPath(new URL("../extension/background.js", import.meta.url));
const PAGE_SCRIPTS = fileURLToPath(new URL("../extension/page-scripts.js", import.meta.url));
export const MANIFEST = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../extension/manifest.json", import.meta.url)), "utf8"));

// Runs extension/background.js against a small fake of the chrome.* API, and plays the native
// host: send() delivers a request and resolves with the extension's answer.
// emailGranted says whether the user turned on the account email in the popup.
// siteAccess says whether the user gave the extension site access there.
export function loadExtension({ windows = [], email = "me@example.com", emailGranted = true, siteAccess = false, identityFails = false, brands, userAgent = "Mozilla/5.0 Chrome/130", brave, holdAttach = false, hold = [], ownBuildId = "" } = {}) {
  const calls = [];
  // Objects made inside the extension's context have another Object prototype, so copy them.
  const record = (...call) => calls.push(JSON.parse(JSON.stringify(call)));
  const listeners = {};
  const hostMessages = [];
  // injected lists the files chrome.scripting ran in pages, pageResults is what each page function
  // answers once page-scripts.js is in, and framesRemoved what removeFramesOfOtherExtensions answers
  // in each frame. attachErrors are thrown by the next debugger.attach calls, one each.
  const state = { windows: [...windows], tabs: [], groups: [], nextId: 100, cdpResults: {}, storage: {}, siteAccess, injected: [], pageResults: {}, framesRemoved: [], attachErrors: [] };
  const attachGates = [];
  // Timers of 15 seconds or more (the idle detaches, the ping every minute) never fire by themselves,
  // and so cannot keep the test process running. fireTimers(delay) runs the ones with that delay.
  const longTimers = [];
  const fakeSetTimeout = (callback, delay, ...args) => {
    if (delay < 15_000) return setTimeout(callback, delay, ...args).unref();
    const timer = { callback: () => callback(...args), delay };
    longTimers.push(timer);
    return timer;
  };
  const fakeClearTimeout = (timer) => {
    const at = longTimers.indexOf(timer);
    if (at >= 0) longTimers.splice(at, 1);
    else clearTimeout(timer);
  };
  // The extension reads build-id.txt and page-scripts.js from its own folder, and says so when there
  // is no build id.
  const fakeFetch = async (url) => {
    if (url.endsWith("/page-scripts.js")) return { ok: true, text: async () => fs.readFileSync(PAGE_SCRIPTS, "utf8") };
    const found = url.endsWith("/build-id.txt") && ownBuildId;
    return { ok: Boolean(found), text: async () => `${ownBuildId}\n` };
  };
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
      getURL: (file) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${file}`,
      reload: () => record("runtime.reload"),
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
    permissions: {
      contains: async (wanted) => (wanted.origins ? state.siteAccess : emailGranted),
      onAdded: event("permissions.added"),
      onRemoved: event("permissions.removed"),
    },
    scripting: {
      executeScript: async ({ target, files, func, args, world }) => {
        record("scripting.executeScript", { target, files, func: func?.name, args, world });
        await wait("scripts");
        if (state.scriptError) throw new Error(state.scriptError);
        if (files) {
          state.injected.push(...files);
          return [{ frameId: 0 }];
        }
        if (func.name === "removeFramesOfOtherExtensions") return state.framesRemoved.map((result, frameId) => ({ frameId, result }));
        if (func.name !== "callPageFunction") return [{ frameId: 0 }];
        return [{ frameId: 0, result: state.injected.includes("page-scripts.js") ? (state.pageResults[args[0]] ?? null) : { missing: true } }];
      },
    },
    debugger: {
      onEvent: event("debugger.event"),
      onDetach: event("debugger.detach"),
      // With holdAttach, an attach waits until the test calls releaseAttach().
      attach: async (target, version) => {
        record("debugger.attach", target, version);
        if (holdAttach) await new Promise((resolve) => attachGates.push(resolve));
        const error = state.attachErrors.shift();
        if (error) throw new Error(error);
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
      onUpdated: event("tabs.updated"),
      sendMessage: async (tabId, message, options) => {
        record("tabs.sendMessage", tabId, message, options);
      },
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
  // The extension's global scope, which also holds the functions background.js declares.
  const scope = { chrome, navigator, console, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, fetch: fakeFetch, Date, URL, TextEncoder, crypto: globalThis.crypto };
  vm.runInNewContext(fs.readFileSync(BACKGROUND, "utf8"), scope, { filename: BACKGROUND });

  let nextId = 1;
  return {
    state,
    calls,
    listeners,
    hostMessages,
    scope,
    // Sends a request as an agent (agent 1 unless told otherwise) and resolves with the answer.
    send: (op, params = {}, agent = 1) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        listeners["host.message"]({ agent, id, op, params });
      }),
    fireTimers: (delay) => longTimers.filter((timer) => timer.delay === delay).forEach((timer) => (longTimers.splice(longTimers.indexOf(timer), 1), timer.callback())),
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
      tabUpdated: (tabId, change) => listeners["tabs.updated"](tabId, change),
      permissionsAdded: () => listeners["permissions.added"]({ origins: ["http://*/*", "https://*/*"] }),
      permissionsRemoved: (removed) => listeners["permissions.removed"](removed),
    },
    // What the popup would show.
    popupStatus: () => new Promise((resolve) => listeners.popup({ type: "status" }, {}, (status) => resolve(JSON.parse(JSON.stringify(status))))),
  };
}

