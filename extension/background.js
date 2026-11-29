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

let hostPort = null;
// When the user last focused a normal window of this profile, in ms since 1970. Agents that find
// several profiles use the one with the newest time.
let lastFocusedAt = 0;
const tabOwners = new Map(); // tab id -> agent id
const detachTimers = new Map(); // attached tab id -> idle detach timer
const pendingAttaches = new Map(); // tab id -> attach promise

function connectHost() {
  if (hostPort) return;
  hostPort = chrome.runtime.connectNative(NATIVE_HOST);
  hostPort.onMessage.addListener(handleHostMessage);
  hostPort.onDisconnect.addListener(() => {
    console.warn("Agent Computer Use host disconnected:", chrome.runtime.lastError?.message);
    hostPort = null;
    for (const tabId of tabOwners.keys()) releaseTab(tabId);
    setTimeout(connectHost, RECONNECT_DELAY_MS);
  });
}

function postToHost(message) {
  hostPort?.postMessage(message);
}

function notifyOwner(tabId, event, params = {}) {
  const agent = tabOwners.get(tabId);
  if (agent !== undefined) postToHost({ agent, event, params: { ...params, tabId } });
}

async function handleHostMessage(message) {
  if (message.op === "agent.disconnected") {
    releaseAgent(message.agent);
    return;
  }
  const operation = operations[message.op];
  try {
    if (!operation) throw new Error(`Unknown operation "${message.op}".`);
    const result = await operation(message.agent, message.params ?? {});
    postToHost({ agent: message.agent, id: message.id, result: result ?? {} });
  } catch (error) {
    postToHost({ agent: message.agent, id: message.id, error: error.message });
  }
}

function requireOwnedTab(agent, tabId) {
  if (tabOwners.get(tabId) !== agent) {
    throw new Error(`Tab ${tabId} is not controlled by this agent. Open a tab with tab_open, or claim one the user named with tab_claim.`);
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

// A group that already has this title in the window is reused and keeps its colour, unless the
// agent passed one. A new group gets color, or defaultColor when the agent did not choose.
async function addToGroup(tab, title, color, defaultColor) {
  const [existingGroup] = await chrome.tabGroups.query({ windowId: tab.windowId, title });
  if (existingGroup) {
    await chrome.tabs.group({ groupId: existingGroup.id, tabIds: tab.id });
    if (color) await chrome.tabGroups.update(existingGroup.id, { color });
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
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

async function openTab(agent, { url, group, color, defaultColor }) {
  const tab = await createBackgroundTab(url || "about:blank");
  tabOwners.set(tab.id, agent);
  if (group) await addToGroup(tab, group, color, defaultColor);
  return { tabId: tab.id };
}

async function claimTab(agent, { tabId }) {
  await chrome.tabs.get(tabId);
  const owner = tabOwners.get(tabId);
  if (owner !== undefined && owner !== agent) throw new Error(`Tab ${tabId} is controlled by another agent.`);
  tabOwners.set(tabId, agent);
  return { tabId };
}

async function closeTab(agent, { tabId }) {
  requireOwnedTab(agent, tabId);
  releaseTab(tabId);
  await chrome.tabs.remove(tabId);
  return { closed: tabId };
}

// Returns { fresh: true } when this call attached the debugger, so the agent knows to
// re-enable the DevTools domains it relies on.
async function attachTab(agent, { tabId }) {
  requireOwnedTab(agent, tabId);
  const fresh = await ensureAttached(tabId);
  scheduleIdleDetach(tabId);
  return { fresh };
}

async function ensureAttached(tabId) {
  if (detachTimers.has(tabId)) return false;
  if (!pendingAttaches.has(tabId)) {
    const attach = chrome.debugger
      .attach({ tabId }, DEBUGGER_PROTOCOL_VERSION)
      .then(() => detachTimers.set(tabId, null))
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
  chrome.debugger.detach({ tabId }).catch(() => {});
}

async function sendCommand(agent, { tabId, method, params }) {
  requireOwnedTab(agent, tabId);
  await ensureAttached(tabId);
  scheduleIdleDetach(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params ?? {});
}

function releaseTab(tabId) {
  detachTab(tabId);
  tabOwners.delete(tabId);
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

// Tells an agent which profile this extension runs in. The email is empty when the profile is
// not signed in to Chrome.
async function ping() {
  let email = "";
  try {
    ({ email = "" } = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" }));
  } catch {
    // Without the identity permission, or when Chrome cannot say, the profile has no name.
  }
  return {
    version: chrome.runtime.getManifest().version,
    profile: email,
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
  notifyOwner(source.tabId, "cdp.event", { method, params });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  clearTimeout(detachTimers.get(source.tabId));
  detachTimers.delete(source.tabId);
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

chrome.tabs.onRemoved.addListener((tabId) => {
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
    sendResponse({
      hostConnected: hostPort !== null,
      controlledTabs: [...tabOwners.keys()],
      attachedTabs: [...detachTimers.keys()],
    });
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
