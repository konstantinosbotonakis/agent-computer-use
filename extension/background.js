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
  "Page.javascriptDialogOpening": (p) => ({ type: p.type, message: clip(p.message), defaultPrompt: clip(p.defaultPrompt) }),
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
  return { tabId: tab.id };
}

async function claimTab(agent, { tabId }, isLive) {
  const tab = await chrome.tabs.get(tabId);
  requireControllable(tab);
  if (!isLive()) throw new Error("The agent disconnected before it could claim the tab.");
  const owner = tabOwners.get(tabId);
  if (owner !== undefined && owner !== agent) throw new Error(`Tab ${tabId} is controlled by another agent.`);
  tabOwners.set(tabId, agent);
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
async function attachTab(agent, { tabId }) {
  requireOwnedTab(agent, tabId);
  const attached = await ensureAttached(tabId);
  requireOwnedTab(agent, tabId);
  scheduleIdleDetach(tabId);
  const fresh = attached || freshFor.get(tabId) !== agent;
  freshFor.set(tabId, agent);
  return { fresh };
}

async function ensureAttached(tabId) {
  if (detachTimers.has(tabId)) return false;
  if (!pendingAttaches.has(tabId)) {
    // Not an extension's page, not the browser's own: the debugger would let an agent into those.
    const attach = chrome.tabs
      .get(tabId)
      .then(requireControllable)
      .then(() => chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION))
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

function scheduleIdleDetach(tabId) {
  clearTimeout(detachTimers.get(tabId));
  detachTimers.set(tabId, setTimeout(() => detachTab(tabId), IDLE_DETACH_MS));
}

function detachTab(tabId) {
  if (!detachTimers.has(tabId)) return;
  clearTimeout(detachTimers.get(tabId));
  detachTimers.delete(tabId);
  freshFor.delete(tabId);
  chrome.debugger.detach({ tabId }).catch(() => {});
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
  "cdp.send": sendCommand,
};

chrome.debugger.onEvent.addListener((source, method, params) => {
  // A tab that ends up on a page agents may not control (a script set the address, say) is let go
  // of, whatever sent it there.
  if (method === "Page.frameNavigated" && !params?.frame?.parentId && !isControllableAddress(params?.frame?.url)) {
    notifyOwner(source.tabId, "tab.released", { reason: "blocked_address" });
    releaseTab(source.tabId);
    return;
  }
  const filter = Object.hasOwn(EVENT_FILTERS, method) ? EVENT_FILTERS[method] : undefined;
  if (filter) notifyOwner(source.tabId, "cdp.event", { method, params: filter(params ?? {}) });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  clearTimeout(detachTimers.get(source.tabId));
  detachTimers.delete(source.tabId);
  freshFor.delete(source.tabId);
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
