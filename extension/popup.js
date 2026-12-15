const hostLine = document.getElementById("host");
const summaryLine = document.getElementById("summary");
const tabList = document.getElementById("tabs");
const releaseButton = document.getElementById("release");
const nameForm = document.getElementById("name");
const labelInput = document.getElementById("label");
const emailBox = document.getElementById("share-email");
const siteBox = document.getElementById("site-access");

// Each box stands for optional permissions, off until the user ticks it. Chrome asks the user then,
// and clearing the box gives them back.
const EMAIL_PERMISSIONS = { permissions: ["identity", "identity.email"] };
const SITE_ACCESS = { origins: ["http://*/*", "https://*/*"] };

function permissionBox(box, wanted) {
  const show = async () => {
    box.checked = await chrome.permissions.contains(wanted);
  };
  box.addEventListener("change", async () => {
    // request has to be the first thing the change handler awaits, while the click still counts as
    // the user's own action.
    if (box.checked) await chrome.permissions.request(wanted);
    else await chrome.permissions.remove(wanted);
    await show();
  });
  show();
}

async function render() {
  const status = await chrome.runtime.sendMessage({ type: "status" });
  hostLine.textContent = status.hostConnected
    ? "Connected to the local agent bridge."
    : status.hostConnecting
      ? "Waiting for the local agent bridge. If this stays, run: npx @csltd/agent-computer-use install, then reload the extension."
      : "Not connected to the local agent bridge. Run: npx @csltd/agent-computer-use install";
  hostLine.className = status.hostConnected ? "" : "status-off";

  summaryLine.textContent = status.controlledTabs.length
    ? `Agents control ${status.controlledTabs.length} tab(s), ${status.attachedTabs.length} with the debugger attached.`
    : "No tabs are controlled by agents.";
  tabList.replaceChildren();
  for (const tabId of status.controlledTabs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) continue;
    const item = document.createElement("li");
    item.textContent = tab.title || tab.url;
    tabList.append(item);
  }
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
});

render();
permissionBox(emailBox, EMAIL_PERMISSIONS);
permissionBox(siteBox, SITE_ACCESS);
