// Agent Computer Use background worker.
//
// Local coding agents reach this worker through the native host (com.agentcomputeruse.host).
// The worker opens the agents' tabs in the background, keeps each task's tabs in its own tab
// group, and forwards each agent's DevTools commands to the tabs it owns through
// chrome.debugger. Agents never get Chrome's remote debugging port, and they can only reach
// tabs they opened or that they claimed on the user's request.

const NATIVE_HOST = "com.agentcomputeruse.host";
const DEBUGGER_PROTOCOL_VERSION = "1.3";
const RECONNECT_DELAY_MS = 10 * 1000;
// Chrome shows its "started debugging this browser" bar while the debugger is attached, so
// the worker detaches from a tab once its agent has been quiet for this long.
const IDLE_DETACH_MS = 2 * 60 * 1000;
// After each tool call, an agent that will not need the debugger until its next one asks for it to
// go this soon instead (see markIdle), so the bar shows only while agents act.
const QUICK_DETACH_MS = 20 * 1000;
// Site access, an optional permission the user turns on in the popup, lets the worker run
// page-scripts.js and indicator.js in agents' tabs through chrome.scripting, without the debugger.
const SITE_ACCESS = { origins: ["http://*/*", "https://*/*"] };
// install writes a build id next to the extension's files and the host's. The worker reads its own
// once, when it starts, and the host's comes with each answer to a ping, sent this often. When they
// differ, install has replaced the files since this extension was loaded, and it reloads itself.
// A Chrome Web Store install has no such file, and updates through the store instead.
const BUILD_ID_FILE = "build-id.txt";
const PING_INTERVAL_MS = 60 * 1000;

// The DevTools commands the tools need, and no others, so an agent cannot read cookies, change
// downloads, add scripts to every page and so on through this extension. src/browser.mjs sends
// exactly these, and test/extension.test.mjs checks that the two lists agree.
const ALLOWED_CDP_METHODS = new Set([
  "Page.enable",
  "Runtime.enable",
  "Log.enable",
  "Network.enable",
  "Emulation.setFocusEmulationEnabled",
  "Page.getFrameTree",
  "Page.createIsolatedWorld",
  "Runtime.evaluate",
  "Page.navigate",
  "Page.reload",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.handleJavaScriptDialog",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Input.setInterceptDrags",
  "Input.dispatchDragEvent",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride",
]);
// Parameters of the allowed commands that give an agent more than the tools need: running a script
// on every load of a page, and giving a script world access to every origin. (The second name is
// spelled the way the DevTools protocol spells it, with its typo, and the right way too.)
const FORBIDDEN_PARAMETERS = {
  "Page.reload": ["scriptToEvaluateOnLoad"],
  "Page.createIsolatedWorld": ["grantUniveralAccess", "grantUniversalAccess"],
};
// The DevTools events src/browser.mjs reads, each cut down to the fields it uses. Chrome sends many
// more events (data received, load finished, timing and so on), and much bigger ones (request
// headers, post data, script stacks), which would only cross to the host and the agent for nothing.
// Text is clipped to bound what one event can carry.
const clip = (text, length = 10_000) => (typeof text === "string" && text.length > length ? text.slice(0, length) : text);
// What Chrome hands over when it lets the debugger finish an HTML drag, which the drop sends back
// whole. One message to Chrome can carry at most a megabyte, so a drag that holds more (a big
// text/html copy of a selection, say) keeps the formats that fit in this many bytes, and a page
// cannot send more than that this way.
const DRAG_DATA_LIMIT = 800_000;
function fitDragData(data) {
  const items = [];
  let size = 0;
  for (const item of data.items ?? []) {
    const itemSize = new TextEncoder().encode(JSON.stringify(item)).length;
    if (size + itemSize > DRAG_DATA_LIMIT) continue;
    items.push(item);
    size += itemSize;
  }
  return { ...data, items };
}
const EVENT_FILTERS = {
  "Runtime.consoleAPICalled": (p) => ({
    type: p.type,
    args: (p.args ?? []).map((a) => ({ type: a.type, value: clip(a.value), description: clip(a.description) })),
    stackTrace: p.stackTrace && { callFrames: (p.stackTrace.callFrames ?? []).slice(0, 1).map((f) => ({ url: f.url, lineNumber: f.lineNumber })) },
  }),
  "Runtime.exceptionThrown": (p) => ({
    exceptionDetails: {
      text: clip(p.exceptionDetails?.text),
      url: p.exceptionDetails?.url,
      lineNumber: p.exceptionDetails?.lineNumber,
      exception: p.exceptionDetails?.exception && { description: clip(p.exceptionDetails.exception.description) },
    },
  }),
  "Runtime.executionContextsCleared": () => ({}),
  // Which script context is a frame's own, so that evaluate runs only in the page it checked.
  "Runtime.executionContextCreated": (p) => ({ context: { id: p.context?.id, auxData: { frameId: p.context?.auxData?.frameId, isDefault: p.context?.auxData?.isDefault } } }),
  "Log.entryAdded": (p) => ({ entry: { level: p.entry.level, text: clip(p.entry.text), url: p.entry.url } }),
  "Network.requestWillBeSent": (p) => ({ requestId: p.requestId, type: p.type, frameId: p.frameId, request: { method: p.request.method, url: clip(p.request.url, 2000) } }),
  "Network.responseReceived": (p) => ({ requestId: p.requestId, response: { status: p.response.status } }),
  "Network.loadingFailed": (p) => ({ requestId: p.requestId, canceled: p.canceled, errorText: p.errorText }),
  "Page.javascriptDialogOpening": (p) => ({ url: p.url, type: p.type, message: clip(p.message), defaultPrompt: clip(p.defaultPrompt) }),
  "Page.javascriptDialogClosed": () => ({}),
  "Page.frameStartedLoading": (p) => ({ frameId: p.frameId }),
  "Page.frameStoppedLoading": (p) => ({ frameId: p.frameId }),
  "Page.frameNavigated": (p) => ({ frame: { id: p.frame.id, parentId: p.frame.parentId, loaderId: p.frame.loaderId, url: clip(p.frame.url, 2000) }, type: p.type }),
  "Page.loadEventFired": () => ({}),
  "Page.navigatedWithinDocument": (p) => ({ frameId: p.frameId, url: clip(p.url, 2000) }),
  "Input.dragIntercepted": (p) => ({ data: fitDragData(p.data ?? {}) }),
  "Page.downloadWillBegin": (p) => ({ guid: p.guid, url: clip(p.url, 2000), suggestedFilename: clip(p.suggestedFilename, 500) }),
  "Page.downloadProgress": (p) => ({ guid: p.guid, totalBytes: p.totalBytes, receivedBytes: p.receivedBytes, state: p.state }),
};
// The addresses an agent can open, and navigate to: web pages, and data: pages, which have no access
// to extension APIs, and exactly about:blank. Everything else is refused, including local files, the
// browser's own pages, this and other extensions' pages (chrome-extension:), javascript:, and any
// address that cannot be read as a whole one. A relative address such as popup.html would be read
// by Chrome as a page of this extension, so failing to read an address must refuse it.
const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "data:"]);
// The addresses of tabs an agent may control: those, and the page Chrome shows for a failed load.
const CONTROLLABLE_PROTOCOLS = new Set([...OPENABLE_PROTOCOLS, "chrome-error:"]);

let hostPort = null;
let pingTimer = null;
const ownBuildId = (async () => {
  try {
    const response = await fetch(chrome.runtime.getURL(BUILD_ID_FILE));
    return response.ok ? (await response.text()).trim() : "";
  } catch {
    return "";
  }
})();
// The SHA-256 digest of page-scripts.js. Browser calls its functions by name, so the worker runs them
// only for a Browser whose copy of the file is the same.
const ownPageScripts = (async () => {
  try {
    const text = await (await fetch(chrome.runtime.getURL("page-scripts.js"))).text();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return "";
  }
})();

// Reloads the extension, once for each build the host reports, so a host whose build never matches
// (an extension loaded from another folder, say) cannot make it reload again and again.
async function reloadIfOutOfDate(hostBuildId) {
  const own = await ownBuildId;
  if (!own || !hostBuildId || own === hostBuildId) return;
  try {
    const { reloadedForBuild } = await chrome.storage.local.get("reloadedForBuild");
    if (reloadedForBuild === hostBuildId) return;
    await chrome.storage.local.set({ reloadedForBuild: hostBuildId });
  } catch {
    return; // Without storage there is no way to avoid a loop, so do not reload.
  }
  chrome.runtime.reload();
}

function schedulePing(port) {
  clearTimeout(pingTimer);
  pingTimer = setTimeout(() => {
    if (hostPort !== port) return;
    port.postMessage({ op: "host.ping" });
    schedulePing(port);
  }, PING_INTERVAL_MS);
}
// True once the host has answered, or an agent has sent a request. A port exists before that, even
// when the host is not installed, so the popup only says "connected" after this.
let hostReady = false;
// When the user last focused a normal window of this profile, in ms since 1970. Agents that find
// several profiles use the one with the newest time.
let lastFocusedAt = 0;
const tabOwners = new Map(); // tab id -> agent id
const liveAgents = new Set(); // ids of the agents connected to the current host process
const nonDiscardable = new Set(); // ids of the tabs that were marked autoDiscardable: false, to be put back
const freshFor = new Map(); // tab id -> the agent that was last told the debugger had just attached
const detachTimers = new Map(); // attached tab id -> idle detach timer
const pendingAttaches = new Map(); // tab id -> attach promise
// The downloads and dialogs of attached tabs that are not over yet: tab id -> set of download ids and
// "dialog". Only the debugger reports how they end, so it stays attached until they do.
const unfinished = new Map();

function connectHost() {
  if (hostPort) return;
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  hostPort = port;
  hostReady = false;
  liveAgents.clear();
  port.onMessage.addListener((message) => handleHostMessage(port, message));
  port.onDisconnect.addListener(() => {
    console.warn("Agent Computer Use host disconnected:", chrome.runtime.lastError?.message);
    hostPort = null;
    hostReady = false;
    clearTimeout(pingTimer);
    liveAgents.clear();
    for (const tabId of tabOwners.keys()) releaseTab(tabId);
    setTimeout(connectHost, RECONNECT_DELAY_MS);
  });
  port.postMessage({ op: "host.ping" });
  schedulePing(port);
}

function postToHost(message) {
  hostPort?.postMessage(message);
}

function notifyOwner(tabId, event, params = {}) {
  const agent = tabOwners.get(tabId);
  if (agent !== undefined) postToHost({ agent, event, params: { ...params, tabId } });
}

async function handleHostMessage(port, message) {
  if (hostPort === port) hostReady = true;
  // Only the host itself sends a pong. A message from an agent has an agent id.
  if (message.op === "host.pong" && message.agent === undefined) {
    await reloadIfOutOfDate(message.buildId);
    return;
  }
  if (message.op === "agent.disconnected") {
    liveAgents.delete(message.agent);
    releaseAgent(message.agent);
    return;
  }
  liveAgents.add(message.agent);
  // Operations that wait for Chrome ask this before they give the agent anything, because the
  // agent can disconnect, or the host restart, while they wait. Agent ids start again from 1 in a
  // new host, so a reply for an old host is dropped too.
  const isLive = () => hostPort === port && liveAgents.has(message.agent);
  // Only the operations listed below, not what every object has (constructor, toString and so on).
  const operation = Object.hasOwn(operations, message.op) ? operations[message.op] : undefined;
  try {
    if (!operation) throw new Error(`Unknown operation "${message.op}".`);
    const result = await operation(message.agent, message.params ?? {}, isLive);
    if (hostPort === port) postToHost({ agent: message.agent, id: message.id, result: result ?? {} });
  } catch (error) {
    if (hostPort === port) postToHost({ agent: message.agent, id: message.id, error: error.message });
  }
}

function protocolOf(address) {
  try {
    return new URL(address).protocol;
  } catch {
    return null;
  }
}

// Returns the address in its canonical form, which is what Chrome is given, so that Chrome and this
// check cannot read it differently (stray spaces, capitals, odd escapes).
function requireOpenable(address) {
  if (address === "about:blank") return address;
  const protocol = protocolOf(address);
  if (protocol === null) {
    throw new Error(`"${address}" is not a whole address. Agents can only open addresses that start with http:// or https://.`);
  }
  if (!OPENABLE_PROTOCOLS.has(protocol)) {
    throw new Error(`Agents can only open http:, https: and data: addresses, and about:blank, not ${protocol} addresses.`);
  }
  return new URL(address).href;
}

// A tab with no address yet is one that is still opening, so it is not held back.
function isControllableAddress(address) {
  return !address || address === "about:blank" || CONTROLLABLE_PROTOCOLS.has(protocolOf(address));
}

// Both where the tab is and where it is going count.
function requireControllable(tab) {
  for (const address of [tab.url ?? "", tab.pendingUrl ?? ""]) {
    if (!isControllableAddress(address)) {
      throw new Error(`Tab ${tab.id} shows a page that agents may not control (${protocolOf(address) ?? "an unreadable address"}). Agents can control web pages, and only those.`);
    }
  }
}

function requireOwnedTab(agent, tabId) {
  if (tabOwners.get(tabId) !== agent) {
    throw new Error(`Tab ${tabId} is not controlled by this agent. It may be a tab that this agent never opened or was handed, or one that was released.`);
  }
}

async function listTabs(agent) {
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
  const groupTitles = new Map(groups.map((group) => [group.id, group.title]));
  return {
    tabs: tabs.map((tab) => ({
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      group: groupTitles.get(tab.groupId) ?? null,
      active: tab.active,
      controlledByYou: tabOwners.get(tab.id) === agent,
      controlledByAnotherAgent: tabOwners.has(tab.id) && tabOwners.get(tab.id) !== agent,
    })),
  };
}

// The tab groups this extension made: window id and title -> group id. An agent's tab only ever
// joins one of these, never a group the user made with the same name, whose tabs it should not
// share a group with. (tabGroups.query would not do either: its title is a pattern.)
const agentGroups = new Map();
const groupQueues = new Map(); // key -> the last request to join that group, so requests go one by one

function groupKey(windowId, title) {
  return `${windowId}\u0000${title}`;
}

// Joins the group this extension made for the title in the tab's window, and keeps its colour
// unless the agent passed one. A new group gets color, or defaultColor when the agent did not
// choose. Requests for one group run one after the other, so two agents starting a task at the
// same moment do not each make a group.
function addToGroup(tab, title, color, defaultColor) {
  const key = groupKey(tab.windowId, title);
  const request = (groupQueues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => joinGroup(key, tab, title, color, defaultColor));
  groupQueues.set(key, request);
  request.then(
    () => groupQueues.get(key) === request && groupQueues.delete(key),
    () => groupQueues.get(key) === request && groupQueues.delete(key),
  );
  return request;
}

async function joinGroup(key, tab, title, color, defaultColor) {
  const known = agentGroups.get(key);
  // The user can close a group or drag it to another window.
  const existing = known === undefined ? null : await chrome.tabGroups.get(known).catch(() => null);
  if (existing && existing.windowId === tab.windowId) {
    await chrome.tabs.group({ groupId: existing.id, tabIds: tab.id });
    if (color) await chrome.tabGroups.update(existing.id, { color });
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
  agentGroups.set(key, groupId);
  const groupColor = color ?? defaultColor;
  await chrome.tabGroups.update(groupId, groupColor ? { title, color: groupColor } : { title });
}

// Opens the tab in the window the user used last. When this profile has no normal window open,
// it makes one without taking focus, with the new tab as its only tab.
async function createBackgroundTab(url) {
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  if (window?.type === "normal") return chrome.tabs.create({ windowId: window.id, url, active: false });
  const created = await chrome.windows.create({ url, focused: false });
  return (created.tabs ?? (await chrome.tabs.query({ windowId: created.id })))[0];
}

async function openTab(agent, { url, group, color, defaultColor }, isLive) {
  const tab = await createBackgroundTab(requireOpenable(url || "about:blank"));
  // The agent can be gone by now, and nobody would ever close the tab.
  const discard = async (reason) => {
    releaseTab(tab.id);
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw new Error(reason);
  };
  if (!isLive()) await discard("The agent disconnected while the tab was opening, so the tab was closed.");
  tabOwners.set(tab.id, agent);
  // Chrome can discard a background tab to save memory, which would end the debugger session. This
  // only applies to tabs the agent opened. A tab the user lets it claim keeps the user's setting.
  await chrome.tabs.update(tab.id, { autoDiscardable: false }).then(() => nonDiscardable.add(tab.id), () => {});
  try {
    if (group) await addToGroup(tab, group, color, defaultColor);
  } catch (error) {
    await discard(`The tab opened but could not join the tab group "${group}", so it was closed: ${error.message}`);
  }
  if (!isLive()) await discard("The agent disconnected while the tab was opening, so the tab was closed.");
  // A page that loads fast can be done before the tab was the agent's, so it gets the marks now. A
  // tab that is still loading gets them, again, once it has loaded.
  preparePage(tab.id);
  return { tabId: tab.id };
}

async function claimTab(agent, { tabId }, isLive) {
  const tab = await chrome.tabs.get(tabId);
  requireControllable(tab);
  if (!isLive()) throw new Error("The agent disconnected before it could claim the tab.");
  const owner = tabOwners.get(tabId);
  if (owner !== undefined && owner !== agent) throw new Error(`Tab ${tabId} is controlled by another agent.`);
  tabOwners.set(tabId, agent);
  preparePage(tabId);
  return { tabId };
}

async function closeTab(agent, { tabId }) {
  requireOwnedTab(agent, tabId);
  nonDiscardable.delete(tabId); // it is about to be gone, so there is nothing to put back
  releaseTab(tabId);
  await chrome.tabs.remove(tabId);
  return { closed: tabId };
}

// Returns { fresh: true } when this call attached the debugger, so the agent knows to
// re-enable the DevTools domains it relies on.
//
// It is also fresh the first time a new owner asks, because the domains the last owner enabled
// belong to its state, not the new owner's, even if the debugger stayed attached in between.
// sites is the list of the agent's AGENT_COMPUTER_USE_SITES, or null for every site.
async function attachTab(agent, { tabId, removeExtensionFrames = false, sites = null }) {
  requireOwnedTab(agent, tabId);
  const attached = await ensureAttached(tabId, { removeFramesFor: removeExtensionFrames ? { agent, sites } : undefined });
  requireOwnedTab(agent, tabId);
  scheduleIdleDetach(tabId);
  const fresh = attached || freshFor.get(tabId) !== agent;
  freshFor.set(tabId, agent);
  return { fresh };
}

// removeFramesFor is { agent, sites }: the agent that may have other extensions' frames removed from
// the tab, while it still controls the tab, and the sites where it may.
async function ensureAttached(tabId, { removeFramesFor } = {}) {
  if (detachTimers.has(tabId)) return false;
  if (!pendingAttaches.has(tabId)) {
    // Not an extension's page, not the browser's own: the debugger would let an agent into those.
    const attach = chrome.tabs
      .get(tabId)
      .then(requireControllable)
      .then(() => attachDebugger(tabId, removeFramesFor))
      .then(() => {
        // The agent can let go of the tab while the attach is under way. Do not keep the debugger
        // (and Chrome's debugging bar) on a tab nobody uses.
        if (!tabOwners.has(tabId)) {
          chrome.debugger.detach({ tabId }).catch(() => {});
          throw new Error(`Tab ${tabId} is not controlled by an agent any more.`);
        }
        detachTimers.set(tabId, null);
      })
      .finally(() => pendingAttaches.delete(tabId));
    pendingAttaches.set(tabId, attach);
    await attach;
    return true;
  }
  await pendingAttaches.get(tabId);
  return false;
}

// Chrome refuses the debugger on a page that shows a frame of another extension, such as a password
// manager's offer to save a login. With site access, and unless the agent turned it off, those frames
// are removed and the debugger tried again.
async function attachDebugger(tabId, removeFramesFor) {
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
  } catch (error) {
    if (removeFramesFor === undefined || !/different extension/.test(error.message) || !(await clearExtensionFrames(tabId, removeFramesFor))) throw error;
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
  }
}

// Returns how many frames were removed. The agent can have let go of the tab while the attach was
// under way, and then the tab is the user's again.
async function clearExtensionFrames(tabId, { agent, sites }) {
  if (!(await hasSiteAccess()) || tabOwners.get(tabId) !== agent) return 0;
  const results = await chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: removeFramesOfOtherExtensions, args: [chrome.runtime.id, sites] })
    .catch(() => []);
  return results.reduce((removed, { result }) => removed + (result ?? 0), 0);
}

// Runs in each frame of the page, so it uses nothing else from this file. Some extensions keep their
// frames in closed shadow roots, which only an extension's script can open.
//
// A page on a site outside sites is left as it is, by the same rule as siteAllowed in
// src/browser.mjs. Each frame checks the page it is in when the script runs, because the tab can have
// gone to another site since the agent last heard where it was. A frame inside the page knows only
// the page's origin, which is the last of its ancestor origins.
function removeFramesOfOtherExtensions(ownId, sites) {
  const origins = [location.origin, ...Array.from(location.ancestorOrigins)];
  const pageOrigin = origins[origins.length - 1];
  const host = pageOrigin === "null" ? "" : new URL(pageOrigin).hostname;
  const blankPage = window === window.top && location.href === "about:blank";
  if (sites && !blankPage && !sites.some((site) => host === site || host.endsWith("." + site))) return 0;
  let removed = 0;
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      const shadowRoot = chrome.dom.openOrClosedShadowRoot(element);
      if (shadowRoot) visit(shadowRoot);
      const source = element.tagName === "IFRAME" || element.tagName === "FRAME" ? element.src : "";
      if (source.startsWith("chrome-extension://") && !source.startsWith(`chrome-extension://${ownId}/`)) {
        element.remove();
        removed++;
      }
    }
  };
  visit(document);
  return removed;
}

// A download or dialog that is not over yet holds the debugger whatever the delay.
function scheduleIdleDetach(tabId, delay = IDLE_DETACH_MS) {
  clearTimeout(detachTimers.get(tabId));
  const detachUnlessBusy = () => (unfinished.get(tabId)?.size ? scheduleIdleDetach(tabId, delay) : detachTab(tabId));
  detachTimers.set(tabId, setTimeout(detachUnlessBusy, delay));
}

function detachTab(tabId) {
  if (!detachTimers.has(tabId)) return;
  clearTimeout(detachTimers.get(tabId));
  detachTimers.delete(tabId);
  freshFor.delete(tabId);
  unfinished.delete(tabId);
  chrome.debugger.detach({ tabId }).catch(() => {});
}

// An agent has finished a tool call and needs nothing from the debugger until its next one.
function markIdle(agent, { tabId }) {
  requireOwnedTab(agent, tabId);
  if (detachTimers.get(tabId)) scheduleIdleDetach(tabId, QUICK_DETACH_MS);
  return {};
}

function noteUnfinished(tabId, method, params) {
  const pending = unfinished.get(tabId) ?? new Set();
  switch (method) {
    case "Page.downloadWillBegin":
      pending.add(params.guid);
      break;
    case "Page.downloadProgress":
      if (params.state !== "inProgress") pending.delete(params.guid);
      break;
    case "Page.javascriptDialogOpening":
      pending.add("dialog");
      break;
    case "Page.javascriptDialogClosed":
      pending.delete("dialog");
      break;
    default:
      return;
  }
  unfinished.set(tabId, pending);
}

const hasSiteAccess = () => chrome.permissions.contains(SITE_ACCESS).catch(() => false);

// Runs a function of page-scripts.js in the tab's top frame, in the extension's own script world. That
// world lasts until the page navigates, with or without the debugger, and so do the references of a
// snapshot kept in it. Answers { ran: false } with the reason when it cannot, and Browser then runs the
// function through the debugger: when the user has not given site access, when Browser's copy of the
// file differs, or on a page Chrome lets no extension script, such as a blank or data: page.
async function runPageScript(agent, { tabId, name, args = {}, scripts }) {
  requireOwnedTab(agent, tabId);
  const tab = await chrome.tabs.get(tabId);
  requireControllable(tab);
  const unavailable = (reason) => ({ ran: false, reason, url: tab.url, status: tab.status });
  if (!scripts || scripts !== (await ownPageScripts)) return unavailable("scripts");
  if (!(await hasSiteAccess())) return unavailable("site access");
  if (!/^https?:/.test(tab.url ?? "")) return unavailable("page");
  const target = { tabId, frameIds: [0] };
  // The agent can lose the tab while the checks above wait, and nothing may run in it then.
  const execute = (injection) => {
    requireOwnedTab(agent, tabId);
    return chrome.scripting.executeScript({ target, ...injection });
  };
  const run = async () => (await execute({ func: callPageFunction, args: [name, args] }))[0]?.result;
  let result;
  try {
    result = await run();
    if (result?.missing) {
      await execute({ files: ["page-scripts.js"] });
      result = await run();
    }
  } catch (error) {
    if (/Cannot access/.test(error.message)) return unavailable("page");
    throw error;
  }
  requireOwnedTab(agent, tabId);
  return { ran: true, value: result, url: tab.url };
}

// Runs in the page, so it uses nothing else from this file.
function callPageFunction(name, args) {
  const page = globalThis.agentComputerUsePage;
  if (!page) return { missing: true };
  return Object.hasOwn(page, name) ? page[name](args) : { error: `page-scripts.js has no function ${name}.` };
}

// On a page an agent controls, when the extension has site access: the marks of indicator.js, and
// the reports of the page's dialogs.
async function preparePage(tabId) {
  if (!(await hasSiteAccess()) || !tabOwners.has(tabId)) return;
  const target = { tabId, frameIds: [0] };
  await chrome.scripting.executeScript({ target, files: ["indicator.js"] }).catch(() => {});
  await chrome.scripting.executeScript({ target, func: relayDialogs }).catch(() => {});
  await chrome.scripting.executeScript({ target, world: "MAIN", func: reportDialogs }).catch(() => {});
  // The agent can let go of the tab, or the user take site access back, while the marks go in,
  // after they were asked to come off.
  if (!tabOwners.has(tabId) || !(await hasSiteAccess())) hideIndicator(tabId);
}

// Runs in the page's own script world, where its alert, confirm and prompt are. Chrome tells only a
// debugger that is attached already about a dialog, and no debugger can answer one that opened
// before it attached. So each dialog is reported, by an event that relayDialogs handles before the
// dialog opens, and again once it is over. A page can get around this, or send such events itself,
// and then only its own tab is the worse for it.
function reportDialogs() {
  const installed = Symbol.for("agentComputerUseDialogs");
  if (window[installed]) return;
  window[installed] = true;
  for (const kind of ["alert", "confirm", "prompt"]) {
    const original = window[kind];
    window[kind] = function (...args) {
      const report = (open) => document.dispatchEvent(new CustomEvent("agent-computer-use-dialog", { detail: JSON.stringify({ open, kind, text: String(args[0] ?? "") }) }));
      report(true);
      try {
        return original.apply(this, args);
      } finally {
        report(false);
      }
    };
  }
}

// Runs in the extension's world of the same page, and passes on what reportDialogs reports.
function relayDialogs() {
  if (globalThis.agentComputerUseDialogRelay) return;
  globalThis.agentComputerUseDialogRelay = true;
  document.addEventListener("agent-computer-use-dialog", (event) => {
    chrome.runtime.sendMessage({ ...JSON.parse(event.detail), type: "page-dialog" }).catch(() => {});
  });
}

// A message, since the user may just have taken site access back, and then no script can run there.
function hideIndicator(tabId) {
  chrome.tabs.sendMessage(tabId, { type: "hide-indicator" }, { frameId: 0 }).catch(() => {});
}

async function sendCommand(agent, { tabId, method, params }) {
  if (!ALLOWED_CDP_METHODS.has(method)) {
    throw new Error(`The DevTools command ${method} is not allowed. Agent Computer Use only sends the commands its tools need.`);
  }
  for (const name of FORBIDDEN_PARAMETERS[method] ?? []) {
    if (params && Object.hasOwn(params, name)) throw new Error(`The DevTools parameter ${name} of ${method} is not allowed.`);
  }
  const sent = method === "Page.navigate" ? { ...params, url: requireOpenable(params?.url ?? "") } : (params ?? {});
  requireOwnedTab(agent, tabId);
  await ensureAttached(tabId);
  requireOwnedTab(agent, tabId);
  // Where the tab is now, in case a script moved it and Chrome's event has not arrived yet.
  requireControllable(await chrome.tabs.get(tabId));
  if (method === "Page.navigateToHistoryEntry") {
    // An entry the tab visited before it was opened to the agent could be a page the agent may not use.
    const { entries = [] } = await chrome.debugger.sendCommand({ tabId }, "Page.getNavigationHistory");
    const entry = entries.find((candidate) => candidate.id === params?.entryId);
    if (!entry || !isControllableAddress(entry.url)) throw new Error("That history entry is not a page that agents may go to.");
  }
  scheduleIdleDetach(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, sent);
}

function releaseTab(tabId) {
  // The tab is the user's again, and Chrome may discard it to save memory, as it does any tab.
  if (nonDiscardable.delete(tabId)) chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  if (tabOwners.has(tabId)) hideIndicator(tabId);
  detachTab(tabId);
  tabOwners.delete(tabId);
  freshFor.delete(tabId);
}

function releaseAgent(agent) {
  for (const [tabId, owner] of tabOwners) {
    if (owner === agent) releaseTab(tabId);
  }
}

function browserName() {
  const brands = (navigator.userAgentData?.brands ?? []).map(({ brand }) => brand);
  if (navigator.brave || brands.includes("Brave")) return "Brave";
  if (brands.includes("Microsoft Edge") || /\bEdg\//.test(navigator.userAgent)) return "Edge";
  if (brands.includes("Chromium") && !brands.includes("Google Chrome")) return "Chromium";
  return "Chrome";
}

const LABEL_LIMIT = 60;

// The name the user gave this profile in the popup, which agents see when they choose.
async function readLabel() {
  try {
    return (await chrome.storage.local.get("profileLabel")).profileLabel ?? "";
  } catch {
    return "";
  }
}

async function setLabel(text) {
  const label = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL_LIMIT);
  if (label) await chrome.storage.local.set({ profileLabel: label });
  else await chrome.storage.local.remove("profileLabel");
  return label;
}

// A random token, made once and kept in this profile's storage. The local program finds the profile
// folder that holds it, to read the profile's name from Chrome's own files. It is not an identity
// and says nothing about the user.
let profileTokenPromise = null;
function profileToken() {
  profileTokenPromise ??= (async () => {
    try {
      const { profileToken: kept } = await chrome.storage.local.get("profileToken");
      if (kept) return kept;
      const token = crypto.randomUUID();
      await chrome.storage.local.set({ profileToken: token });
      return token;
    } catch {
      return "";
    }
  })();
  return profileTokenPromise;
}

// Tells an agent which profile this extension runs in. The account email is read only when the
// user turned it on in the popup, which grants the optional identity permissions, and it is empty
// when the profile is not signed in. emailShared tells the local program the same, so it leaves
// out the account it could read from Chrome's own files.
async function ping() {
  let emailShared = false;
  let email = "";
  try {
    emailShared = await chrome.permissions.contains({ permissions: ["identity", "identity.email"] });
    if (emailShared) ({ email = "" } = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" }));
  } catch {
    // When Chrome cannot say, the profile has no email.
  }
  return {
    version: chrome.runtime.getManifest().version,
    profile: email,
    emailShared,
    label: await readLabel(),
    profileToken: await profileToken(),
    extensionId: chrome.runtime.id,
    browser: browserName(),
    lastFocusedAt,
  };
}

const operations = {
  ping,
  "tabs.list": listTabs,
  "tabs.open": openTab,
  "tabs.claim": claimTab,
  "tabs.close": closeTab,
  "tabs.attach": attachTab,
  "tabs.idle": markIdle,
  "cdp.send": sendCommand,
  "page.run": runPageScript,
};

chrome.debugger.onEvent.addListener((source, method, params) => {
  // A tab that ends up on a page agents may not control (a script set the address, say) is let go
  // of, whatever sent it there.
  if (method === "Page.frameNavigated" && !params?.frame?.parentId && !isControllableAddress(params?.frame?.url)) {
    notifyOwner(source.tabId, "tab.released", { reason: "blocked_address" });
    releaseTab(source.tabId);
    return;
  }
  noteUnfinished(source.tabId, method, params ?? {});
  const filter = Object.hasOwn(EVENT_FILTERS, method) ? EVENT_FILTERS[method] : undefined;
  if (filter) notifyOwner(source.tabId, "cdp.event", { method, params: filter(params ?? {}) });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  clearTimeout(detachTimers.get(source.tabId));
  detachTimers.delete(source.tabId);
  freshFor.delete(source.tabId);
  unfinished.delete(source.tabId);
  // "canceled_by_user" means the user dismissed Chrome's debugging bar to stop the agent. The tab
  // stops being the agent's, so no later command attaches to it again. The user has to ask for
  // the tab to be claimed again.
  if (reason === "canceled_by_user") {
    notifyOwner(source.tabId, "tab.released", { reason });
    releaseTab(source.tabId);
    return;
  }
  notifyOwner(source.tabId, "tab.detached", { reason });
});

chrome.tabGroups.onRemoved.addListener((group) => {
  for (const [key, id] of agentGroups) if (id === group.id) agentGroups.delete(key);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  nonDiscardable.delete(tabId);
  notifyOwner(tabId, "tab.closed");
  releaseTab(tabId);
});

// Agents learn where their tabs go while the debugger is off too. A tab that goes to a page agents may
// not control is let go of, as the debugger's events do, and a page that loads gets the marks.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!tabOwners.has(tabId)) return;
  if (change.url !== undefined && !isControllableAddress(change.url)) {
    notifyOwner(tabId, "tab.released", { reason: "blocked_address" });
    releaseTab(tabId);
    return;
  }
  if (change.url !== undefined) notifyOwner(tabId, "tab.updated", { url: change.url });
  if (change.status === "complete") preparePage(tabId);
});

// Site access, turned on in the popup, marks the pages agents control already.
chrome.permissions.onAdded.addListener(() => {
  for (const tabId of tabOwners.keys()) preparePage(tabId);
});

// Taking site access back takes the marks off the pages agents control too. Agents forget the dialogs
// those pages reported, since no report of their closing counts from then on.
chrome.permissions.onRemoved.addListener(({ origins = [] }) => {
  if (!origins.length) return;
  for (const tabId of tabOwners.keys()) {
    hideIndicator(tabId);
    notifyOwner(tabId, "tab.dialog", { open: false });
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const focusedAt = Date.now();
  const window = await chrome.windows.get(windowId).catch(() => null);
  if (window?.type === "normal") lastFocusedAt = focusedAt;
});

// The popup asks for status and can release every agent tab at once.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "status") {
    readLabel().then((label) =>
      sendResponse({
        hostConnected: hostReady,
        hostConnecting: hostPort !== null && !hostReady,
        controlledTabs: [...tabOwners.keys()],
        attachedTabs: [...detachTimers.keys()],
        label,
      }),
    );
    return true; // the answer comes later
  } else if (message.type === "set-label") {
    setLabel(message.label).then((label) => sendResponse({ label }));
    return true;
  } else if (message.type === "release-all") {
    for (const tabId of [...tabOwners.keys()]) {
      notifyOwner(tabId, "tab.released");
      releaseTab(tabId);
    }
    sendResponse({ released: true });
  } else if (message.type === "stop-tab" && sender.frameId === 0 && tabOwners.has(sender.tab?.id)) {
    // The user clicked the Stop button of indicator.js on a page an agent controls.
    notifyOwner(sender.tab.id, "tab.released", { reason: "stopped_in_page" });
    releaseTab(sender.tab.id);
  } else if (message.type === "page-dialog" && sender.frameId === 0 && tabOwners.has(sender.tab?.id)) {
    // A dialog that a page an agent controls opened or closed, from reportDialogs. While the debugger
    // is attached, Chrome reports the opening itself, and handle_dialog can answer it. A tab that its
    // window does not show has its dialogs dismissed by Chrome at once, so they hold nothing up.
    // Nothing takes the scripts out of a page when the user takes site access back, and then their
    // reports are ignored.
    const tabId = sender.tab.id;
    if (message.open === true && (detachTimers.has(tabId) || !sender.tab.active)) return;
    const dialog = { open: message.open === true, type: String(message.kind), message: String(message.text).slice(0, 2000), url: sender.url };
    hasSiteAccess().then((granted) => {
      if (granted && tabOwners.has(tabId)) notifyOwner(tabId, "tab.dialog", dialog);
    });
  }
});

// Registering onStartup makes Chrome start this worker, and so the host, when the browser opens.
chrome.runtime.onStartup.addListener(connectHost);
chrome.runtime.onInstalled.addListener(connectHost);
connectHost();
chrome.windows
  .getLastFocused({ windowTypes: ["normal"] })
  .then((window) => {
    if (window?.focused) lastFocusedAt = Date.now();
  })
  .catch(() => {});
