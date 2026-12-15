const stateBadge = document.getElementById("state");
const hostHelp = document.getElementById("host");
const hostMessage = document.getElementById("host-message");
const command = document.getElementById("command");
const copyButton = document.getElementById("copy");
const summaryLine = document.getElementById("summary");
const tabList = document.getElementById("tabs");
const releaseButton = document.getElementById("release");
const nameForm = document.getElementById("name");
const labelInput = document.getElementById("label");
const saveButton = document.getElementById("save");
const emailBox = document.getElementById("share-email");
const siteBox = document.getElementById("site-access");

// Each box stands for optional permissions, off until the user ticks it. Chrome asks the user then,
// and clearing the box gives them back.
const EMAIL_PERMISSIONS = { permissions: ["identity", "identity.email"] };
const SITE_ACCESS = { origins: ["http://*/*", "https://*/*"] };

// What the popup shows for each state of the connection to the native host.
const HOST_STATES = {
  connected: { badge: "Connected", help: "" },
  connecting: {
    badge: "Connecting",
    help: "Waiting for the local agent bridge. If this does not change, run this command in a terminal, then reload the extension at chrome://extensions.",
  },
  missing: { badge: "Not connected", help: "The local agent bridge is not set up for this browser. Run this command in a terminal." },
};

// The popup stays open while the user watches agents work, so it draws itself again this often.
const REFRESH_MS = 2000;
let drawnTabs = "";
let latestDraw = 0;

// A request or removal that Chrome turns down, or that fails, such as one made while Chrome still
// runs an older copy of the extension, is explained under the box, which then shows what Chrome holds.
function permissionBox(box, wanted) {
  const error = document.getElementById(`${box.id}-error`);
  const show = async () => {
    box.checked = await chrome.permissions.contains(wanted);
  };
  box.addEventListener("change", async () => {
    const turningOn = box.checked;
    let problem = "";
    try {
      // request has to be the first thing the change handler awaits, while the click still counts as
      // the user's own action.
      const changed = turningOn ? await chrome.permissions.request(wanted) : await chrome.permissions.remove(wanted);
      if (!changed) problem = turningOn ? "Chrome did not turn this on." : "Chrome did not turn this off.";
    } catch (failure) {
      problem = `Chrome did not change this setting: ${failure.message}`;
    }
    error.textContent = problem;
    error.hidden = !problem;
    await show();
  });
  show();
}

const siteOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

// One agent tab, which comes to the front when clicked. Tabs with the debugger attached are marked,
// since those are the ones Chrome's debugging bar is shown for.
function tabRow({ tab, debuggerAttached }) {
  const part = (className, text) => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
  };
  const row = document.createElement("button");
  row.type = "button";
  row.className = "tab";
  row.title = tab.url;
  row.append(part("tab-title", tab.title || tab.url), part("tab-site", siteOf(tab.url)));
  if (debuggerAttached) row.append(part("tab-mark", "Debugger"));
  row.addEventListener("click", async () => {
    // The tab can have moved to another window since the row was drawn, so its window is the one
    // Chrome reports now.
    const { windowId } = await chrome.tabs.update(tab.id, { active: true });
    chrome.windows.update(windowId, { focused: true });
  });
  const item = document.createElement("li");
  item.append(row);
  return item;
}

async function render() {
  const draw = ++latestDraw;
  const status = await chrome.runtime.sendMessage({ type: "status" });
  const shown = [];
  for (const tabId of status.controlledTabs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) shown.push({ tab, debuggerAttached: status.attachedTabs.includes(tabId) });
  }
  // A draw that a newer one started after leaves the page to that one, so a slow answer cannot put
  // back an older state.
  if (draw !== latestDraw) return;

  const state = status.hostConnected ? "connected" : status.hostConnecting ? "connecting" : "missing";
  stateBadge.textContent = HOST_STATES[state].badge;
  stateBadge.className = `state ${state}`;
  hostMessage.textContent = HOST_STATES[state].help;
  hostHelp.hidden = state === "connected";
  // The rows are drawn again only when something changed, so a row the user is on keeps its focus.
  const drawing = JSON.stringify(shown.map(({ tab, debuggerAttached }) => [tab.id, tab.title, tab.url, debuggerAttached]));
  if (drawing !== drawnTabs) tabList.replaceChildren(...shown.map(tabRow));
  drawnTabs = drawing;
  summaryLine.hidden = shown.length > 0;
  releaseButton.hidden = status.controlledTabs.length === 0;
  if (document.activeElement !== labelInput) labelInput.value = status.label ?? "";
}

releaseButton.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "release-all" });
  render();
});

nameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const { label } = await chrome.runtime.sendMessage({ type: "set-label", label: labelInput.value });
  labelInput.value = label;
  saveButton.textContent = "Saved";
});

labelInput.addEventListener("input", () => {
  saveButton.textContent = "Save";
});

copyButton.addEventListener("click", async () => {
  await navigator.clipboard.writeText(command.textContent);
  copyButton.textContent = "Copied";
});

document.getElementById("version").textContent = `Version ${chrome.runtime.getManifest().version}`;
render();
setInterval(render, REFRESH_MS);
permissionBox(emailBox, EMAIL_PERMISSIONS);
permissionBox(siteBox, SITE_ACCESS);
