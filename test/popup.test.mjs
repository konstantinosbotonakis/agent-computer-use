import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const POPUP = fileURLToPath(new URL("../extension/popup.js", import.meta.url));
const POPUP_HTML = fs.readFileSync(fileURLToPath(new URL("../extension/popup.html", import.meta.url)), "utf8");
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// Runs extension/popup.js against a small stand-in for the page's elements (there is no DOM library
// here) and for chrome.runtime, chrome.tabs and chrome.permissions. status is what the background
// worker would say. emailGranted and sitesGranted say whether the email permissions and site access
// are held, and userAccepts is the user's answer when Chrome asks for either.
function openPopup(status, { emailGranted = false, sitesGranted = false, userAccepts = true } = {}) {
  const handlers = {};
  const sent = [];
  const permissions = { granted: { email: emailGranted, sites: sitesGranted }, calls: [] };
  const kind = (wanted) => (wanted.origins ? "sites" : "email");
  const element = (id) => {
    const found = {
      id,
      textContent: "",
      className: "",
      hidden: false,
      value: "",
      checked: false,
      children: [],
      addEventListener: (type, handler) => ((handlers[id] ??= {})[type] ??= []).push(handler),
      replaceChildren() {
        this.children = [];
      },
      append(child) {
        this.children.push(child);
      },
    };
    return found;
  };
  const elements = Object.fromEntries([...POPUP_HTML.matchAll(/\bid="([a-z-]+)"/g)].map((match) => [match[1], element(match[1])]));
  const document = { activeElement: null, getElementById: (id) => elements[id], createElement: () => ({ textContent: "" }) };
  const chrome = {
    runtime: {
      sendMessage: async (message) => {
        sent.push(JSON.parse(JSON.stringify(message))); // made in another context, so copied
        if (message.type === "status") return status();
        if (message.type === "set-label") return { label: message.label.trim() };
        return {};
      },
    },
    tabs: { get: async (tabId) => (tabId === 99 ? Promise.reject(new Error("gone")) : { id: tabId, title: `Tab ${tabId}`, url: `https://example.com/${tabId}` }) },
    permissions: {
      contains: async (wanted) => permissions.granted[kind(wanted)],
      request: async (wanted) => {
        permissions.calls.push(["request", JSON.parse(JSON.stringify(wanted))]);
        permissions.granted[kind(wanted)] = userAccepts;
        return userAccepts;
      },
      remove: async (wanted) => {
        permissions.calls.push(["remove", JSON.parse(JSON.stringify(wanted))]);
        permissions.granted[kind(wanted)] = false;
        return true;
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(POPUP, "utf8"), { document, chrome }, { filename: POPUP });
  return {
    elements,
    document,
    sent,
    permissions,
    fire: async (id, type, event = { preventDefault() {} }) => {
      assert.ok(handlers[id]?.[type]?.length, `${id} has a ${type} handler`);
      for (const handler of handlers[id][type]) await handler(event);
      await settle();
    },
    handlerCount: (id, type) => handlers[id]?.[type]?.length ?? 0,
  };
}

const connected = (extra = {}) => ({ hostConnected: true, hostConnecting: false, controlledTabs: [], attachedTabs: [], label: "", ...extra });

test("the popup says whether the host is connected, waiting or missing", async () => {
  let status = connected();
  const popup = openPopup(() => status);
  await settle();
  assert.equal(popup.elements.host.textContent, "Connected to the local agent bridge.");
  assert.equal(popup.elements.host.className, "");

  for (const [next, text] of [
    [{ hostConnected: false, hostConnecting: true }, /^Waiting for the local agent bridge/],
    [{ hostConnected: false, hostConnecting: false }, /^Not connected to the local agent bridge/],
  ]) {
    status = connected(next);
    await popup.fire("release", "click");
    assert.match(popup.elements.host.textContent, text);
    assert.equal(popup.elements.host.className, "status-off");
  }
});

test("the popup lists the tabs agents control, and the button to release them shows only then", async () => {
  const popup = openPopup(() => connected({ controlledTabs: [3, 99, 4], attachedTabs: [3] }));
  await settle();
  assert.equal(popup.elements.summary.textContent, "Agents control 3 tab(s), 1 with the debugger attached.");
  assert.deepEqual(popup.elements.tabs.children.map((item) => item.textContent), ["Tab 3", "Tab 4"], "a tab that is gone is left out");
  assert.equal(popup.elements.release.hidden, false);

  const none = openPopup(() => connected());
  await settle();
  assert.equal(none.elements.summary.textContent, "No tabs are controlled by agents.");
  assert.equal(none.elements.release.hidden, true);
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
  assert.equal(popup.elements.summary.textContent, "No tabs are controlled by agents.");
});

test("each button has one handler, and clicking release does not add the name form's handler again", async () => {
  const popup = openPopup(() => connected({ controlledTabs: [3] }));
  await settle();
  assert.equal(popup.handlerCount("release", "click"), 1);
  assert.equal(popup.handlerCount("name", "submit"), 1, "the name form is wired up when the popup opens");
  await popup.fire("release", "click");
  await popup.fire("release", "click");
  assert.equal(popup.handlerCount("name", "submit"), 1);
  assert.equal(popup.handlerCount("release", "click"), 1);
});

test("the name box shows the profile's name, and saving it sends it and shows what was kept", async () => {
  const popup = openPopup(() => connected({ label: "Work" }));
  await settle();
  assert.equal(popup.elements.label.value, "Work");

  popup.elements.label.value = "  Client work  ";
  let prevented = 0;
  await popup.fire("name", "submit", { preventDefault: () => prevented++ });
  assert.equal(prevented, 1, "the form does not reload the popup");
  assert.deepEqual(popup.sent.find((message) => message.type === "set-label"), { type: "set-label", label: "  Client work  " });
  assert.equal(popup.elements.label.value, "Client work");
});

test("while the user is typing in the name box, drawing the popup again does not overwrite it", async () => {
  const popup = openPopup(() => connected({ label: "Saved name" }));
  await settle();
  popup.elements.label.value = "Half typed";
  popup.document.activeElement = popup.elements.label;
  await popup.fire("release", "click");
  assert.equal(popup.elements.label.value, "Half typed");
  popup.document.activeElement = null;
  await popup.fire("release", "click");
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
});

test("clearing the email box gives the permissions back", async () => {
  const popup = openPopup(() => connected(), { emailGranted: true });
  await settle();
  popup.elements["share-email"].checked = false;
  await popup.fire("share-email", "change");
  assert.deepEqual(popup.permissions.calls, [["remove", { permissions: ["identity", "identity.email"] }]]);
  assert.equal(popup.elements["share-email"].checked, false);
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
