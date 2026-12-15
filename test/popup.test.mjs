import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const POPUP = fileURLToPath(new URL("../extension/popup.js", import.meta.url));
const POPUP_HTML = fs.readFileSync(fileURLToPath(new URL("../extension/popup.html", import.meta.url)), "utf8");
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// A stand-in for one element of the page (there is no DOM library here).
function element(id) {
  return {
    id,
    textContent: "",
    className: "",
    hidden: false,
    value: "",
    checked: false,
    children: [],
    listeners: {},
    addEventListener(type, handler) {
      (this.listeners[type] ??= []).push(handler);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    append(...children) {
      this.children.push(...children);
    },
  };
}

// Runs extension/popup.js against stand-ins for the page's elements and for chrome.runtime,
// chrome.tabs, chrome.windows and chrome.permissions. status is what the background worker would
// say. emailGranted and sitesGranted say whether the email permissions and site access are held,
// userAccepts is the user's answer when Chrome asks for either, removable whether Chrome removes
// them when asked, and refuse makes Chrome throw that message instead. tabs.get for tab 5 waits until
// the test calls answerSlowTab().
function openPopup(status, { emailGranted = false, sitesGranted = false, userAccepts = true, removable = true, refuse } = {}) {
  const sent = [];
  const switched = [];
  const copied = [];
  const refreshes = [];
  let answerSlowTab;
  const slowTab = new Promise((resolve) => (answerSlowTab = resolve));
  const permissions = { granted: { email: emailGranted, sites: sitesGranted }, calls: [] };
  const kind = (wanted) => (wanted.origins ? "sites" : "email");
  const elements = Object.fromEntries([...POPUP_HTML.matchAll(/\bid="([a-z-]+)"/g)].map((match) => [match[1], element(match[1])]));
  const document = { activeElement: null, getElementById: (id) => elements[id], createElement: () => element() };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: "0.4.0" }),
      sendMessage: async (message) => {
        sent.push(JSON.parse(JSON.stringify(message))); // made in another context, so copied
        if (message.type === "status") return status();
        if (message.type === "set-label") return { label: message.label.trim() };
        return {};
      },
    },
    tabs: {
      get: async (tabId) => {
        if (tabId === 99) throw new Error("gone");
        if (tabId === 5) await slowTab;
        return { id: tabId, windowId: 7, title: `Tab ${tabId}`, url: `https://site${tabId}.example.com/page` };
      },
      // The tab has moved to window 8 since the popup drew it.
      update: async (tabId, change) => {
        switched.push(["tab", tabId, JSON.parse(JSON.stringify(change))]);
        return { id: tabId, windowId: 8 };
      },
    },
    windows: { update: async (windowId, change) => switched.push(["window", windowId, JSON.parse(JSON.stringify(change))]) },
    permissions: {
      contains: async (wanted) => permissions.granted[kind(wanted)],
      request: async (wanted) => {
        permissions.calls.push(["request", JSON.parse(JSON.stringify(wanted))]);
        if (refuse) throw new Error(refuse);
        permissions.granted[kind(wanted)] = userAccepts;
        return userAccepts;
      },
      remove: async (wanted) => {
        permissions.calls.push(["remove", JSON.parse(JSON.stringify(wanted))]);
        if (removable) permissions.granted[kind(wanted)] = false;
        return removable;
      },
    },
  };
  const navigator = { clipboard: { writeText: async (text) => copied.push(text) } };
  const setInterval = (callback, ms) => refreshes.push({ callback, ms });
  vm.runInNewContext(fs.readFileSync(POPUP, "utf8"), { document, chrome, navigator, setInterval, URL }, { filename: POPUP });
  const fireOn = async (target, type, event = { preventDefault() {} }) => {
    assert.ok(target.listeners[type]?.length, `${target.id ?? "element"} has a ${type} handler`);
    for (const handler of target.listeners[type]) await handler(event);
    await settle();
  };
  return {
    elements,
    document,
    sent,
    switched,
    copied,
    refreshes,
    permissions,
    fire: (id, type, event) => fireOn(elements[id], type, event),
    fireOn,
    handlerCount: (id, type) => elements[id].listeners[type]?.length ?? 0,
    answerSlowTab: () => answerSlowTab(),
    refresh: async () => {
      for (const { callback } of refreshes) await callback();
      await settle();
    },
  };
}

const connected = (extra = {}) => ({ hostConnected: true, hostConnecting: false, controlledTabs: [], attachedTabs: [], label: "", ...extra });
// What each row of the tab list shows: the title, the site and the debugger mark, if any.
const rows = (popup) => popup.elements.tabs.children.map((item) => item.children[0].children.map((part) => part.textContent));

test("the popup shows whether the host is connected, waiting or missing, with the command to fix it", async () => {
  let status = connected();
  const popup = openPopup(() => status);
  await settle();
  assert.equal(popup.elements.state.textContent, "Connected");
  assert.equal(popup.elements.state.className, "state connected");
  assert.equal(popup.elements.host.hidden, true, "no help while connected");

  for (const [next, badge, state, text] of [
    [{ hostConnected: false, hostConnecting: true }, "Connecting", "connecting", /^Waiting for the local agent bridge/],
    [{ hostConnected: false, hostConnecting: false }, "Not connected", "missing", /^The local agent bridge is not set up/],
  ]) {
    status = connected(next);
    await popup.refresh();
    assert.equal(popup.elements.state.textContent, badge);
    assert.equal(popup.elements.state.className, `state ${state}`);
    assert.equal(popup.elements.host.hidden, false);
    assert.match(popup.elements["host-message"].textContent, text);
  }
  assert.match(POPUP_HTML, /<code id="command">npx @csltd\/agent-computer-use install<\/code>/);
});

test("the Copy button copies the install command", async () => {
  const popup = openPopup(() => connected({ hostConnected: false }));
  await settle();
  popup.elements.command.textContent = "npx @csltd/agent-computer-use install";
  await popup.fire("copy", "click");
  assert.deepEqual(popup.copied, ["npx @csltd/agent-computer-use install"]);
  assert.equal(popup.elements.copy.textContent, "Copied");
});

test("the popup lists the tabs agents control, marks those with the debugger, and the button to release them shows only then", async () => {
  const popup = openPopup(() => connected({ controlledTabs: [3, 99, 4], attachedTabs: [3] }));
  await settle();
  assert.deepEqual(rows(popup), [["Tab 3", "site3.example.com", "Debugger"], ["Tab 4", "site4.example.com"]], "a tab that is gone is left out");
  assert.equal(popup.elements.summary.hidden, true);
  assert.equal(popup.elements.release.hidden, false);

  const none = openPopup(() => connected());
  await settle();
  assert.equal(none.elements.summary.hidden, false);
  assert.match(POPUP_HTML, /<p id="summary"[^>]*>No tabs are controlled by agents\.<\/p>/);
  assert.equal(none.elements.release.hidden, true);
});

test("clicking a tab in the list brings it to the front, in the window it is in now", async () => {
  const popup = openPopup(() => connected({ controlledTabs: [4] }));
  await settle();
  await popup.fireOn(popup.elements.tabs.children[0].children[0], "click");
  assert.deepEqual(popup.switched, [["tab", 4, { active: true }], ["window", 8, { focused: true }]]);
});

test("the popup draws itself again every 2 seconds, and keeps the rows it has while nothing changed", async () => {
  let status = connected({ controlledTabs: [3] });
  const popup = openPopup(() => status);
  await settle();
  assert.deepEqual(popup.refreshes.map(({ ms }) => ms), [2000]);
  const first = popup.elements.tabs.children[0];
  await popup.refresh();
  assert.equal(popup.elements.tabs.children[0], first, "the same row, so it keeps the focus");

  status = connected({ controlledTabs: [3], attachedTabs: [3] });
  await popup.refresh();
  assert.deepEqual(rows(popup), [["Tab 3", "site3.example.com", "Debugger"]]);
  status = connected();
  await popup.refresh();
  assert.deepEqual(rows(popup), []);
  assert.equal(popup.elements.summary.hidden, false);
});

test("a draw that a newer one overtook leaves the newer state on the page", async () => {
  let status = connected({ controlledTabs: [5] });
  const popup = openPopup(() => status);
  await settle(); // the first draw waits for tab 5
  status = connected({ hostConnected: false });
  await popup.refresh();
  assert.equal(popup.elements.state.textContent, "Not connected");
  popup.answerSlowTab();
  await settle();
  assert.equal(popup.elements.state.textContent, "Not connected", "the older draw changed nothing");
  assert.deepEqual(rows(popup), []);
  assert.equal(popup.elements.release.hidden, true);
});

test("the button releases every agent tab and then shows the new state", async () => {
  let status = connected({ controlledTabs: [3] });
  const popup = openPopup(() => status);
  await settle();
  assert.equal(popup.elements.release.hidden, false);

  status = connected();
  await popup.fire("release", "click");
  assert.deepEqual(popup.sent.map((message) => message.type), ["status", "release-all", "status"]);
  assert.equal(popup.elements.release.hidden, true, "the list was drawn again");
  assert.equal(popup.elements.summary.hidden, false);
});

test("each button has one handler, and drawing the popup again adds none", async () => {
  const popup = openPopup(() => connected({ controlledTabs: [3] }));
  await settle();
  assert.equal(popup.handlerCount("release", "click"), 1);
  assert.equal(popup.handlerCount("name", "submit"), 1, "the name form is wired up when the popup opens");
  await popup.fire("release", "click");
  await popup.refresh();
  assert.equal(popup.handlerCount("name", "submit"), 1);
  assert.equal(popup.handlerCount("release", "click"), 1);
  assert.equal(popup.handlerCount("copy", "click"), 1);
});

test("the version comes from the extension's manifest", async () => {
  const popup = openPopup(() => connected());
  await settle();
  assert.equal(popup.elements.version.textContent, "Version 0.4.0");
});

test("the name box shows the profile's name, and saving it sends it, shows what was kept and says it was saved", async () => {
  const popup = openPopup(() => connected({ label: "Work" }));
  await settle();
  assert.equal(popup.elements.label.value, "Work");

  popup.elements.label.value = "  Client work  ";
  let prevented = 0;
  await popup.fire("name", "submit", { preventDefault: () => prevented++ });
  assert.equal(prevented, 1, "the form does not reload the popup");
  assert.deepEqual(popup.sent.find((message) => message.type === "set-label"), { type: "set-label", label: "  Client work  " });
  assert.equal(popup.elements.label.value, "Client work");
  assert.equal(popup.elements.save.textContent, "Saved");
  await popup.fire("label", "input");
  assert.equal(popup.elements.save.textContent, "Save", "until the name changes again");
});

test("while the user is typing in the name box, drawing the popup again does not overwrite it", async () => {
  const popup = openPopup(() => connected({ label: "Saved name" }));
  await settle();
  popup.elements.label.value = "Half typed";
  popup.document.activeElement = popup.elements.label;
  await popup.refresh();
  assert.equal(popup.elements.label.value, "Half typed");
  popup.document.activeElement = null;
  await popup.refresh();
  assert.equal(popup.elements.label.value, "Saved name");
});

test("the email box starts off, and shows when the user has already turned the email on", async () => {
  const off = openPopup(() => connected());
  await settle();
  assert.equal(off.elements["share-email"].checked, false);
  const on = openPopup(() => connected(), { emailGranted: true });
  await settle();
  assert.equal(on.elements["share-email"].checked, true);
});

test("ticking the email box asks Chrome for the identity permissions, and stays off when the user declines", async () => {
  const wanted = { permissions: ["identity", "identity.email"] };
  const accepted = openPopup(() => connected());
  await settle();
  accepted.elements["share-email"].checked = true;
  await accepted.fire("share-email", "change");
  assert.deepEqual(accepted.permissions.calls, [["request", wanted]]);
  assert.equal(accepted.elements["share-email"].checked, true);

  const declined = openPopup(() => connected(), { userAccepts: false });
  await settle();
  declined.elements["share-email"].checked = true;
  await declined.fire("share-email", "change");
  assert.equal(declined.elements["share-email"].checked, false, "the box shows what Chrome holds");
  assert.equal(declined.elements["share-email-error"].textContent, "Chrome did not turn this on.");
  assert.equal(declined.elements["share-email-error"].hidden, false);
});

test("clearing the email box gives the permissions back, and says so when Chrome keeps them", async () => {
  const popup = openPopup(() => connected(), { emailGranted: true });
  await settle();
  popup.elements["share-email"].checked = false;
  await popup.fire("share-email", "change");
  assert.deepEqual(popup.permissions.calls, [["remove", { permissions: ["identity", "identity.email"] }]]);
  assert.equal(popup.elements["share-email"].checked, false);
  assert.equal(popup.elements["share-email-error"].hidden, true);

  const kept = openPopup(() => connected(), { emailGranted: true, removable: false });
  await settle();
  kept.elements["share-email"].checked = false;
  await kept.fire("share-email", "change");
  assert.equal(kept.elements["share-email"].checked, true);
  assert.equal(kept.elements["share-email-error"].textContent, "Chrome did not turn this off.");
});

test("the site access box shows what Chrome holds, asks for http and https sites, and gives them back", async () => {
  const sites = { origins: ["http://*/*", "https://*/*"] };
  const popup = openPopup(() => connected(), { emailGranted: true });
  await settle();
  assert.equal(popup.elements["site-access"].checked, false, "off, whatever the email box says");
  popup.elements["site-access"].checked = true;
  await popup.fire("site-access", "change");
  assert.equal(popup.elements["site-access"].checked, true);
  popup.elements["site-access"].checked = false;
  await popup.fire("site-access", "change");
  assert.deepEqual(popup.permissions.calls, [["request", sites], ["remove", sites]]);
  assert.equal(popup.elements["site-access"].checked, false);
  assert.equal(popup.elements["share-email"].checked, true, "the email box is left alone");

  const declined = openPopup(() => connected(), { userAccepts: false });
  await settle();
  declined.elements["site-access"].checked = true;
  await declined.fire("site-access", "change");
  assert.equal(declined.elements["site-access"].checked, false);
});

test("when Chrome refuses the request, the popup says why under the box, which then shows what Chrome holds", async () => {
  const refused = "Only permissions specified in the manifest may be requested.";
  const popup = openPopup(() => connected(), { refuse: refused });
  await settle();
  popup.elements["site-access"].checked = true;
  await popup.fire("site-access", "change");
  assert.equal(popup.elements["site-access"].checked, false);
  assert.equal(popup.elements["site-access-error"].hidden, false);
  assert.equal(popup.elements["site-access-error"].textContent, `Chrome did not change this setting: ${refused}`);
  assert.equal(popup.elements["share-email-error"].textContent, "", "the other box has no error");

  popup.elements["site-access"].checked = false;
  await popup.fire("site-access", "change");
  assert.equal(popup.elements["site-access-error"].hidden, true, "the next change clears it");
});
