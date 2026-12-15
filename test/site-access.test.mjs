// Site access: with the optional host permissions, the extension runs the page functions itself,
// through chrome.scripting, and Browser leaves the debugger off for tools that only read the page.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { Browser, siteAllowed } from "../src/browser.mjs";
import { loadExtension } from "./extension-harness.mjs";
import { createFakeBroker, pageCall } from "./fake-broker.mjs";

const PAGE_SCRIPTS = fs.readFileSync(new URL("../extension/page-scripts.js", import.meta.url), "utf8");
const PAGE_SCRIPTS_DIGEST = crypto.createHash("sha256").update(PAGE_SCRIPTS).digest("hex");
const window = { id: 1, type: "normal", focused: true };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const BLOCKED = "Cannot access a chrome-extension:// URL of different extension";

async function openTab(extension, url = "https://example.com/") {
  return (await extension.send("tabs.open", { url })).result.tabId;
}
const scriptsRun = (extension) => extension.calls.filter(([name]) => name === "scripting.executeScript").map(([, options]) => options);
const count = (extension, call) => extension.calls.filter(([name]) => name === call).length;
const events = (extension) => extension.hostMessages.filter((message) => message.event).map(({ event, params }) => [event, params]);

test("the extension runs page functions only with site access, the same page-scripts.js and a web page", async () => {
  const run = (extension, tabId, scripts = PAGE_SCRIPTS_DIGEST) => extension.send("page.run", { tabId, name: "describePage", args: {}, scripts });
  const without = loadExtension({ windows: [window] });
  assert.deepEqual((await run(without, await openTab(without))).result, { ran: false, reason: "site access", url: "https://example.com/" });
  assert.equal(scriptsRun(without).length, 0);

  const extension = loadExtension({ windows: [window], siteAccess: true });
  const web = await openTab(extension);
  assert.equal((await run(extension, web, "a digest of another file")).result.reason, "scripts");
  assert.equal((await run(extension, web, "")).result.reason, "scripts", "a Browser that sends none is older");
  assert.equal((await run(extension, await openTab(extension, "data:text/html,hi"))).result.reason, "page");
  extension.state.scriptError = 'Cannot access contents of url "https://chromewebstore.google.com/".';
  assert.equal((await run(extension, web)).result.reason, "page", "a page Chrome lets no extension script");
  extension.state.scriptError = "Frame with ID 0 was removed.";
  assert.match((await run(extension, web)).error, /was removed/, "other failures are errors");
});

test("the first page function puts page-scripts.js in the top frame, and later ones use what is there", async () => {
  // Site access comes after the tab opened, so the only scripts are the page functions.
  const extension = loadExtension({ windows: [window] });
  const tabId = await openTab(extension);
  extension.state.siteAccess = true;
  extension.state.pageResults.describePage = { title: "Example", url: "https://example.com/" };
  const run = (agent) => extension.send("page.run", { tabId, name: "describePage", args: {}, scripts: PAGE_SCRIPTS_DIGEST }, agent);

  assert.deepEqual((await run()).result, { ran: true, value: { title: "Example", url: "https://example.com/" }, url: "https://example.com/" });
  await run();
  assert.deepEqual(extension.state.injected, ["page-scripts.js"]);
  assert.deepEqual(
    scriptsRun(extension).map((options) => options.func ?? options.files[0]),
    ["callPageFunction", "page-scripts.js", "callPageFunction", "callPageFunction"],
  );
  assert.deepEqual(scriptsRun(extension)[0], { target: { tabId, frameIds: [0] }, func: "callPageFunction", args: ["describePage", {}] });
  assert.match((await run(2)).error, /not controlled by this agent/);
});

test("nothing runs in a tab that the agent lets go of while the extension gets ready to run a page function", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true });
  const tabId = await openTab(extension);
  await settle();
  const before = scriptsRun(extension).length;
  const running = extension.send("page.run", { tabId, name: "describePage", args: {}, scripts: PAGE_SCRIPTS_DIGEST });
  extension.listeners.popup({ type: "release-all" }, {}, () => {});
  assert.match((await running).error, /not controlled by this agent/);
  assert.equal(scriptsRun(extension).length, before);
});

test("no frame is removed from a tab that the agent let go of while the debugger was being attached", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true, holdAttach: true });
  const tabId = await openTab(extension);
  extension.state.attachErrors.push(BLOCKED);
  extension.state.framesRemoved = [1];
  const attaching = extension.send("tabs.attach", { tabId, removeExtensionFrames: true });
  await settle();
  extension.listeners.popup({ type: "release-all" }, {}, () => {});
  extension.releaseAttach();
  assert.match((await attaching).error, /different extension|not controlled/);
  assert.equal(scriptsRun(extension).filter((options) => options.func === "removeFramesOfOtherExtensions").length, 0);
});

test("after a tool call the debugger goes in 20 seconds, unless a download or a dialog holds it, and a command brings back the two minutes", async () => {
  const extension = loadExtension({ windows: [window] });
  const tabId = await openTab(extension);
  const detaches = () => count(extension, "debugger.detach");
  await extension.send("tabs.attach", { tabId });
  assert.deepEqual((await extension.send("tabs.idle", { tabId })).result, {});
  extension.fireTimers(20_000);
  assert.equal(detaches(), 1);

  await extension.send("tabs.attach", { tabId });
  extension.fire.event(tabId, "Page.downloadWillBegin", { guid: "d1", url: "https://example.com/f.zip", suggestedFilename: "f.zip" });
  extension.fire.event(tabId, "Page.javascriptDialogOpening", { type: "alert", message: "Hi" });
  await extension.send("tabs.idle", { tabId });
  extension.fireTimers(20_000);
  assert.equal(detaches(), 1, "the download and the dialog hold it");
  extension.fire.event(tabId, "Page.downloadProgress", { guid: "d1", state: "completed", receivedBytes: 1, totalBytes: 1 });
  extension.fireTimers(20_000);
  assert.equal(detaches(), 1, "the dialog still holds it");
  extension.fire.event(tabId, "Page.javascriptDialogClosed", {});
  extension.fireTimers(20_000);
  assert.equal(detaches(), 2);

  await extension.send("tabs.attach", { tabId });
  await extension.send("tabs.idle", { tabId });
  await extension.send("cdp.send", { tabId, method: "Page.enable", params: {} });
  extension.fireTimers(20_000);
  assert.equal(detaches(), 2, "the command came after the idle note");
  extension.fireTimers(120_000);
  assert.equal(detaches(), 3);
  assert.match((await extension.send("tabs.idle", { tabId }, 2)).error, /not controlled by this agent/);
});

test("agents learn where their tabs go while the debugger is off, and lose a tab that goes to a browser page", async () => {
  const extension = loadExtension({ windows: [window] });
  const tabId = await openTab(extension);
  extension.fire.tabUpdated(tabId, { url: "https://example.com/next" });
  extension.fire.tabUpdated(999, { url: "https://example.com/not-an-agent-tab" });
  extension.fire.tabUpdated(tabId, { title: "Only the title changed" });
  extension.fire.tabUpdated(tabId, { url: "chrome://settings/" });
  assert.deepEqual(events(extension), [
    ["tab.updated", { url: "https://example.com/next", tabId }],
    ["tab.released", { reason: "blocked_address", tabId }],
  ]);
  assert.match((await extension.send("tabs.attach", { tabId })).error, /not controlled by this agent/);
});

test("with site access, agent tabs get the marks when opened, when a page loads, when claimed and when access is granted, and lose them when let go of", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true });
  const tabId = await openTab(extension);
  extension.fire.tabUpdated(tabId, { status: "loading" });
  extension.fire.tabUpdated(tabId, { status: "complete" });
  extension.state.tabs.push({ id: 50, windowId: 1, url: "https://example.org/" });
  await extension.send("tabs.claim", { tabId: 50 });
  await settle();
  assert.deepEqual(extension.state.injected, ["indicator.js", "indicator.js", "indicator.js"], "a page that loaded before the tab was the agent's gets them too");
  assert.deepEqual(scriptsRun(extension)[0], { target: { tabId, frameIds: [0] }, files: ["indicator.js"] });

  await extension.send("tabs.close", { tabId });
  assert.deepEqual(extension.calls.filter(([name]) => name === "tabs.sendMessage").at(-1), ["tabs.sendMessage", tabId, { type: "hide-indicator" }, { frameId: 0 }], "the marks were taken off");
  extension.fire.permissionsAdded();
  await settle();
  assert.equal(extension.state.injected.length, 4, "only the tab still controlled");

  extension.fire.permissionsRemoved({ permissions: ["identity"], origins: [] });
  const hides = () => extension.calls.filter(([name]) => name === "tabs.sendMessage").length;
  const before = hides();
  assert.equal(hides(), before, "taking back another permission leaves the marks");
  extension.fire.permissionsRemoved({ permissions: [], origins: ["http://*/*", "https://*/*"] });
  assert.deepEqual(extension.calls.filter(([name]) => name === "tabs.sendMessage").at(-1), ["tabs.sendMessage", 50, { type: "hide-indicator" }, { frameId: 0 }], "taking site access back takes them off");

  const without = loadExtension({ windows: [window] });
  without.fire.tabUpdated(await openTab(without), { status: "complete" });
  await settle();
  assert.deepEqual(without.state.injected, []);
});

test("marks that go in while the agent lets go of the tab come off again", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true, hold: ["scripts"] });
  const tabId = await openTab(extension);
  const hides = () => extension.calls.filter(([name]) => name === "tabs.sendMessage").length;
  const marksSent = () => scriptsRun(extension).filter((options) => options.files?.includes("indicator.js")).length;
  await settle();
  assert.equal(marksSent(), 1, "the marks are on their way in");
  await new Promise((resolve) => extension.listeners.popup({ type: "release-all" }, {}, resolve));
  assert.equal(hides(), 1);
  extension.release("scripts");
  await settle();
  assert.equal(hides(), 2, "and are taken off once they are in");

  extension.fire.tabUpdated(tabId, { status: "complete" });
  await settle();
  assert.equal(marksSent(), 1, "a tab nobody controls gets no marks");
});

test("marks that go in while the user takes site access back come off again", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true, hold: ["scripts"] });
  await openTab(extension);
  const hides = () => extension.calls.filter(([name]) => name === "tabs.sendMessage").length;
  await settle();
  extension.state.siteAccess = false;
  extension.fire.permissionsRemoved({ permissions: [], origins: ["http://*/*", "https://*/*"] });
  assert.equal(hides(), 1, "taken off before they were in");
  extension.release("scripts");
  await settle();
  assert.equal(hides(), 2, "and again once they are in");
});

test("the Stop button on the page releases the tab, and only the top frame of an agent's tab can ask", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true });
  const tabId = await openTab(extension);
  await extension.send("tabs.attach", { tabId });
  const stop = (sender) => extension.listeners.popup({ type: "stop-tab" }, sender, () => {});
  stop({ tab: { id: tabId }, frameId: 2 });
  stop({ tab: { id: 999 }, frameId: 0 });
  stop({});
  assert.deepEqual(events(extension), []);

  stop({ tab: { id: tabId }, frameId: 0 });
  assert.deepEqual(events(extension), [["tab.released", { reason: "stopped_in_page", tabId }]]);
  assert.equal(count(extension, "debugger.detach"), 1);
  assert.match((await extension.send("tabs.attach", { tabId })).error, /not controlled by this agent/);
});

test("with site access, an attach that another extension's frame blocks removes those frames and tries again, when the agent asks", async () => {
  const extension = loadExtension({ windows: [window] });
  const tabId = await openTab(extension);
  extension.state.siteAccess = true;
  extension.state.attachErrors.push(BLOCKED);
  extension.state.framesRemoved = [1, 0];
  assert.deepEqual((await extension.send("tabs.attach", { tabId, removeExtensionFrames: true, sites: ["example.com"] })).result, { fresh: true });
  assert.deepEqual(scriptsRun(extension), [{ target: { tabId, allFrames: true }, func: "removeFramesOfOtherExtensions", args: ["abcdefghijklmnopabcdefghijklmnop", ["example.com"]] }]);
  assert.equal(count(extension, "debugger.attach"), 2);

  const other = await openTab(extension);
  extension.state.attachErrors.push(BLOCKED);
  assert.match((await extension.send("tabs.attach", { tabId: other })).error, /different extension/, "not asked");
  extension.state.attachErrors.push(BLOCKED);
  extension.state.framesRemoved = [0];
  assert.match((await extension.send("tabs.attach", { tabId: other, removeExtensionFrames: true })).error, /different extension/, "nothing to remove");

  const without = loadExtension({ windows: [window] });
  const tab = await openTab(without);
  without.state.attachErrors.push(BLOCKED);
  assert.match((await without.send("tabs.attach", { tabId: tab, removeExtensionFrames: true })).error, /different extension/, "no site access");
  assert.equal(scriptsRun(without).length, 0);
});

// chrome.scripting runs the function from its source, in the page, as this does.
test("other extensions' frames are removed only from a page on one of the sites, by the same rule as siteAllowed, in the page itself", () => {
  const { scope } = loadExtension({ windows: [window] });
  const source = scope.removeFramesOfOtherExtensions.toString();
  // A frame of the page at pageUrl, or with frameOrigin, inside it. It shows one frame of another extension.
  const removedIn = (pageUrl, sites, frameOrigin) => {
    const page = new URL(pageUrl);
    const frame = { tagName: "IFRAME", src: "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/save.html", remove: () => (frame.removed = true) };
    const context = {
      URL,
      location: frameOrigin ? { href: "about:srcdoc", origin: frameOrigin, ancestorOrigins: [page.origin] } : { href: page.href, origin: page.origin, ancestorOrigins: [] },
      window: { top: frameOrigin ? {} : undefined },
      document: { querySelectorAll: () => [frame] },
      chrome: { dom: { openOrClosedShadowRoot: () => null } },
    };
    context.window.top ??= context.window;
    vm.runInNewContext(`result = (${source})("abcdefghijklmnopabcdefghijklmnop", ${JSON.stringify(sites)})`, context);
    assert.equal(Boolean(frame.removed), context.result === 1);
    return context.result;
  };
  const sites = ["example.com", "shop.test"];
  for (const url of ["https://example.com/a", "https://www.example.com/", "https://eu.shop.test:8443/", "https://notexample.com/", "https://example.com.evil.test/", "about:blank", "data:text/html,hi", "http://127.0.0.1:8080/"]) {
    assert.equal(removedIn(url, sites), siteAllowed(url, sites) ? 1 : 0, url);
  }
  assert.equal(removedIn("https://other.test/", null), 1, "every site, without a list");
  assert.equal(removedIn("https://www.example.com/", sites, "null"), 1, "a sandboxed frame inside an allowed page");
  assert.equal(removedIn("https://other.test/", sites, "https://example.com"), 0, "an allowed frame inside a page on another site");
});

test("with site access, an agent's page reports its dialogs, and the agent hears of those that open in the tab its window shows while the debugger is off", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true });
  const tabId = await openTab(extension);
  await settle();
  assert.deepEqual(scriptsRun(extension).slice(1), [
    { target: { tabId, frameIds: [0] }, func: "relayDialogs" },
    { target: { tabId, frameIds: [0] }, func: "reportDialogs", world: "MAIN" },
  ]);
  const page = "https://example.com/";
  const report = (message, sender = { tab: { id: tabId, active: true }, frameId: 0, url: page }) => extension.listeners.popup({ type: "page-dialog", ...message }, sender, () => {});
  report({ open: true, kind: "confirm", text: "Stay signed in?" });
  report({ open: true, kind: "alert", text: "From a frame" }, { tab: { id: tabId, active: true }, frameId: 3 });
  report({ open: true, kind: "alert", text: "Not an agent's" }, { tab: { id: 999, active: true }, frameId: 0 });
  report({ open: true, kind: "alert", text: "Dismissed at once in the background" }, { tab: { id: tabId, active: false }, frameId: 0 });
  report({ open: false, kind: "confirm", text: "Stay signed in?" });
  await extension.send("tabs.attach", { tabId });
  report({ open: true, kind: "alert", text: "The debugger reports this one" });
  report({ open: false, kind: "alert", text: "The debugger reports this one" });
  await settle();
  assert.deepEqual(
    events(extension).filter(([event]) => event === "tab.dialog"),
    [
      ["tab.dialog", { open: true, type: "confirm", message: "Stay signed in?", url: page, tabId }],
      ["tab.dialog", { open: false, type: "confirm", message: "Stay signed in?", url: page, tabId }],
      ["tab.dialog", { open: false, type: "alert", message: "The debugger reports this one", url: page, tabId }],
    ],
  );
});

test("once the user takes site access back, the pages' dialog reports count no more, and agents forget the dialogs reported", async () => {
  const extension = loadExtension({ windows: [window], siteAccess: true });
  const tabId = await openTab(extension);
  await settle();
  const report = (open) => extension.listeners.popup({ type: "page-dialog", open, kind: "confirm", text: "Stay signed in?" }, { tab: { id: tabId, active: true }, frameId: 0 }, () => {});
  report(true);
  await settle();
  extension.state.siteAccess = false;
  extension.fire.permissionsRemoved({ permissions: [], origins: ["http://*/*", "https://*/*"] });
  report(true);
  report(false);
  await settle();
  assert.deepEqual(
    events(extension).filter(([event]) => event === "tab.dialog"),
    [
      ["tab.dialog", { open: true, type: "confirm", message: "Stay signed in?", tabId }],
      ["tab.dialog", { open: false, tabId }],
    ],
  );
});

// chrome.scripting runs both functions from their source, as this does.
test("the page's alert, confirm and prompt report a dialog before it opens and once it is over, and answer as before", () => {
  const { scope } = loadExtension({ windows: [window] });
  const seen = [];
  const page = {
    CustomEvent: class {
      constructor(type, { detail }) {
        Object.assign(this, { type, detail });
      }
    },
    document: { dispatchEvent: (event) => seen.push([event.type, JSON.parse(event.detail)]) },
    confirm: (text) => seen.push(["shown", text]) && true,
  };
  page.window = page;
  vm.runInNewContext(`(${scope.reportDialogs})(); (${scope.reportDialogs})(); result = confirm("Stay signed in?")`, page);
  assert.equal(page.result, true);
  const reported = (open) => ["agent-computer-use-dialog", { open, kind: "confirm", text: "Stay signed in?" }];
  assert.deepEqual(seen, [reported(true), ["shown", "Stay signed in?"], reported(false)], "once, though the page got the function twice");

  const sent = [];
  const world = { document: { addEventListener: (type, listener) => (world.listener = listener) }, chrome: { runtime: { sendMessage: async (message) => sent.push(message) } } };
  vm.runInNewContext(`(${scope.relayDialogs})()`, world);
  world.listener({ detail: JSON.stringify({ open: true, kind: "alert", text: "Hi", type: "stop-tab" }) });
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ open: true, kind: "alert", text: "Hi", type: "page-dialog" }], "the page cannot send another kind of message");
});

// A broker for an extension with site access. answer(name, args) is what each page function returns.
function siteAccessBroker(answer = () => ({}), { url = "https://example.com/", ...ops } = {}) {
  return createFakeBroker({ ops: { "page.run": ({ args: call }) => ({ ran: true, value: answer(call.name, call.args), url }), ...ops } });
}
const pageAnswers = (name, args) =>
  ({
    documentState: { readyState: "complete", url: "https://example.com/" },
    describePage: { title: "Title", url: "https://example.com/" },
    snapshotPage: args.find ? { matches: ['- button "Send" [ref=e1]'], total: 1 } : args.read ? { text: "Hello", truncated: false } : { text: "Page: Title", refCount: 1, truncated: false },
    pageHasText: { hasText: true, hasTextGone: false },
    revealElement: { revealed: true },
    selectOptions: { selected: ["UK"] },
  })[name];

test("with site access, reading tools run page scripts through the extension and leave the debugger off", async () => {
  const broker = siteAccessBroker(pageAnswers);
  const browser = new Browser(broker);
  assert.match(await browser.openTab({ url: "https://example.com/", group: "Task" }), /Page: Title/);
  assert.equal(await browser.snapshot(7), "Page: Title");
  assert.match(await browser.find(7, { role: "button" }), /button "Send"/);
  assert.equal(await browser.pageText(7, {}), "Hello");
  assert.match(await browser.waitFor(7, { text: "Saved" }), /is on the page/);
  assert.equal(broker.operations("tabs.attach").length, 0);
  assert.deepEqual(broker.commands(), []);
  assert.deepEqual(broker.operations("page.run")[0], { tabId: 7, name: "runOnSite", args: { name: "documentState", args: {}, sites: null }, scripts: PAGE_SCRIPTS_DIGEST });

  // These fire the page's own events, whose handlers can open a dialog that only the debugger reports.
  assert.equal(await browser.scroll(7, { ref: "e1" }), "Scrolled e1 into view.");
  assert.match(await browser.selectOption(7, { ref: "e2", values: ["UK"] }), /Selected "UK"/);
  assert.equal(broker.operations("tabs.attach").length, 2);
});

test("a dialog that a page script makes the page open is reported at once, and can be answered", async () => {
  let open = true;
  const broker = siteAccessBroker(pageAnswers, {
    // The page's change handler opens an alert, which holds the script up until it is answered.
    "page.run": ({ args: call }) => {
      if (call.name !== "selectOptions" || !open) return { ran: true, value: pageAnswers(call.name, call.args), url: "https://example.com/" };
      broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "alert", message: "Saved FR" });
      return new Promise(() => {});
    },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  const started = Date.now();
  await assert.rejects(browser.selectOption(5, { ref: "e2", values: ["FR"] }), /^Error: The page opened a JavaScript alert: "Saved FR"\. Answer it with handle_dialog\.$/);
  assert.ok(Date.now() - started < 1000, "without waiting out the time allowed");
  open = false;
  assert.equal(await browser.handleDialog(5, { accept: true }), 'Accepted the JavaScript alert "Saved FR".');
  assert.match(await browser.selectOption(5, { ref: "e2", values: ["UK"] }), /Selected "UK"/);
});

test("a dialog that the page opened while the debugger was off is reported at once, and the debugger stays off until the user answers it", async () => {
  let open = false;
  const broker = siteAccessBroker(pageAnswers, {
    // A page script waits behind the dialog.
    "page.run": ({ args: call }) => (open ? new Promise(() => {}) : { ran: true, value: pageAnswers(call.name, call.args), url: "https://example.com/" }),
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  const note = /^Error: The page opened a JavaScript confirm: "Stay signed in\?"\. It opened while the debugger was off, so only the user can answer it\. Ask them to answer it in the tab\.$/;
  open = true;
  const reading = browser.snapshot(5);
  await settle();
  broker.emit("tab.dialog", { tabId: 5, open: true, type: "confirm", message: "Stay signed in?" });
  await assert.rejects(reading, note, "a page script under way hears of it");
  const attaches = broker.operations("tabs.attach").length;
  await assert.rejects(browser.click(5, { ref: "e1" }), note);
  await assert.rejects(browser.handleDialog(5, { accept: true }), note);
  assert.equal(broker.operations("tabs.attach").length, attaches, "the debugger stays off");

  open = false;
  broker.emit("tab.dialog", { tabId: 5, open: false, type: "confirm", message: "Stay signed in?" });
  assert.equal(await browser.snapshot(5), "Page: Title");
  broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "alert", message: "Saved" });
  broker.emit("tab.dialog", { tabId: 5, open: false, type: "alert", message: "An earlier one" });
  await assert.rejects(browser.snapshot(5), /The page opened a JavaScript alert: "Saved"\. Answer it with handle_dialog\./, "the debugger's events track its own dialogs");
});

test("the agent learns of a dialog that a page off the sites in AGENT_COMPUTER_USE_SITES opened, but not its text", async () => {
  const broker = siteAccessBroker(pageAnswers);
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  broker.emit("tab.updated", { tabId: 5, url: "https://other.test/" });
  const leftOut = (type) => (error) => error.message.startsWith(`The page opened a JavaScript ${type}: "[left out: the page that opened it is not on one of the sites`) && !/1234/.test(error.message);
  broker.emit("tab.dialog", { tabId: 5, open: true, type: "confirm", message: "Your code is 1234", url: "https://other.test/" });
  await assert.rejects(browser.navigate(5, { url: "https://example.com/" }), leftOut("confirm"));
  broker.emit("tab.dialog", { tabId: 5, open: false });
  broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "alert", message: "Your code is 1234", url: "https://other.test/" });
  await assert.rejects(browser.navigate(5, { url: "https://example.com/" }), leftOut("alert"));
  broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "alert", message: "Saved", url: "https://www.example.com/" });
  await assert.rejects(browser.navigate(5, { url: "https://example.com/" }), /The page opened a JavaScript alert: "Saved"\./, "a page on one of the sites keeps its text");
});

test("tab_open waits through the blank page a new tab starts on, without the debugger", async () => {
  const replies = [
    { ran: false, reason: "page", url: "about:blank", status: "complete" },
    { ran: false, reason: "page", url: "https://example.com/", status: "loading" },
    { ran: true, value: { readyState: "interactive", url: "https://example.com/" }, url: "https://example.com/" },
  ];
  const broker = siteAccessBroker(pageAnswers, { "page.run": ({ args: call }) => replies.shift() ?? { ran: true, value: pageAnswers(call.name, call.args), url: "https://example.com/" } });
  assert.match(await new Browser(broker).openTab({ url: "https://example.com/", group: "Task" }), /Page: Title/);
  assert.equal(replies.length, 0);
  assert.equal(broker.operations("tabs.attach").length, 0);
});

test("without site access, or with an older extension, page scripts run through the debugger as before", async () => {
  for (const pageRun of [{ ran: false, reason: "site access" }, () => Promise.reject(new Error('Unknown operation "page.run".'))]) {
    const broker = createFakeBroker({ ops: { "page.run": pageRun } });
    const browser = new Browser(broker);
    await browser.claimTab(5);
    await browser.snapshot(5);
    assert.ok(broker.operations("tabs.attach").length > 0);
    assert.deepEqual(pageCall(broker.commands("Runtime.evaluate").at(-1)[1].expression), { name: "snapshotPage", args: { maxLength: 40000 }, sites: null });
    await browser.during(5, async () => {});
    assert.equal(broker.operations("tabs.idle").length, 0, "the references live in the debugger's world");
  }
});

test("idle lets the debugger go soon only when the page scripts ran without it, and no viewport or recording holds it", async () => {
  let ran = true;
  const broker = createFakeBroker({ ops: { "page.run": ({ args: call }) => (ran ? { ran: true, value: pageAnswers(call.name, call.args), url: "https://example.com/" } : { ran: false, reason: "site access" }) } });
  const browser = new Browser(broker);
  const idles = () => broker.operations("tabs.idle").length;
  await browser.during(5, async () => {});
  assert.equal(idles(), 0, "a tab it knows nothing about");
  await browser.claimTab(5);
  await browser.during(5, async () => {});
  assert.deepEqual(broker.operations("tabs.idle"), [{ tabId: 5 }]);

  await browser.setViewport(5, { width: 390, height: 844 });
  await browser.during(5, async () => {});
  assert.equal(idles(), 1, "the viewport needs the debugger");
  await browser.setViewport(5, {});
  await browser.recording(5, { action: "start" });
  await browser.during(5, async () => {});
  assert.equal(idles(), 1, "the bar coming and going would change the size of the frames");
  await browser.recording(5, { action: "stop" }).catch(() => {});
  await browser.during(5, async () => {});
  assert.equal(idles(), 2);

  ran = false;
  await browser.snapshot(5);
  await browser.during(5, async () => {});
  assert.equal(idles(), 2);
});

test("an agent whose references are in the other script world, after site access was turned on or off, is told so", async () => {
  for (const accessFirst of [true, false]) {
    let access = accessFirst;
    const lost = { error: "Element e1 is not on the page any more. Take a new snapshot." };
    const answer = (name, args) => (name === "locateElement" ? lost : pageAnswers(name, args));
    const broker = createFakeBroker({
      ops: { "page.run": ({ args: call }) => (access ? { ran: true, value: answer(call.name, call.args), url: "https://example.com/" } : { ran: false, reason: "site access" }) },
      cdp: { "Runtime.evaluate": ({ expression }) => ({ result: { value: answer(pageCall(expression).name, pageCall(expression).args) } }) },
    });
    const browser = new Browser(broker);
    await browser.claimTab(5);
    await browser.snapshot(5);
    access = !accessFirst;
    await assert.rejects(browser.click(5, { ref: "e1" }), new RegExp(`Take a new snapshot\\. That snapshot's references are in another script world: site access was turned ${access ? "on" : "off"}`));
    await browser.snapshot(5);
    await assert.rejects(browser.click(5, { ref: "e1" }), (error) => !/another script world|reset/.test(error.message), "a new snapshot is in the new world");
  }
});

test("the debugger is let go of only once the last tool call under way on the tab has ended", async () => {
  const broker = siteAccessBroker(pageAnswers);
  const browser = new Browser(broker);
  await browser.during(5, () => browser.claimTab(5));
  assert.equal(broker.operations("tabs.idle").length, 1);
  let finishUpload;
  const upload = browser.during(5, () => new Promise((resolve) => (finishUpload = resolve)));
  await browser.during(5, () => browser.snapshot(5));
  assert.equal(broker.operations("tabs.idle").length, 1, "an upload is still going on");
  finishUpload("done");
  assert.equal(await upload, "done");
  assert.equal(broker.operations("tabs.idle").length, 2);
  await assert.rejects(browser.during(5, () => Promise.reject(new Error("failed"))), /failed/);
  assert.equal(broker.operations("tabs.idle").length, 3, "a call that failed counts as ended");

  // The call answers once the extension has the request, before the agent can start the next one.
  let received = false;
  const slow = siteAccessBroker(pageAnswers, { "tabs.idle": () => new Promise((resolve) => setTimeout(() => resolve((received = true)), 50)) });
  const later = new Browser(slow);
  await later.during(5, () => later.claimTab(5));
  assert.equal(received, true);
});

test("references in the extension's world survive the debugger attaching again", async () => {
  let fresh = false;
  const broker = siteAccessBroker((name, args) => (name === "locateElement" ? { error: "Element e1 is not on the page any more. Take a new snapshot." } : pageAnswers(name, args)), {
    "tabs.attach": () => ({ fresh }),
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  await browser.snapshot(5);
  fresh = true;
  await assert.rejects(browser.click(5, { ref: "e1" }), (error) => error.message.endsWith("Take a new snapshot.") && !/reset/.test(error.message));
});

test("where the extension says a tab went counts for AGENT_COMPUTER_USE_SITES, before a page script runs", async () => {
  const broker = siteAccessBroker(pageAnswers);
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  broker.emit("tab.updated", { tabId: 5, url: "https://other.test/" });
  const runs = broker.operations("page.run").length;
  await assert.rejects(browser.snapshot(5), /Tab 5 shows https:\/\/other\.test\/, which is not on one of the sites/);
  assert.equal(broker.operations("page.run").length, runs, "nothing ran in that page");
});

test("a tab known to be on another site gets no debugger, so none of its frames is removed", async () => {
  const broker = siteAccessBroker(pageAnswers);
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  broker.emit("tab.updated", { tabId: 5, url: "https://other.test/" });
  const attaches = broker.operations("tabs.attach").length;
  await assert.rejects(browser.click(5, { ref: "e1" }), /Tab 5 shows https:\/\/other\.test\/, which is not on one of the sites/);
  await assert.rejects(browser.evaluate(5, { expression: "1" }), /Tab 5 shows https:\/\/other\.test\//);
  assert.equal(broker.operations("tabs.attach").length, attaches);
});

test("where the tab went while a page script ran outweighs the address the extension read before it", async () => {
  // The page's change handler sends the tab to another site, and Chrome says so before the extension answers.
  const broker = siteAccessBroker(pageAnswers, {
    "page.run": ({ args: call }) => {
      if (call.name === "selectOptions") broker.emit("tab.updated", { tabId: 5, url: "https://other.test/" });
      return { ran: true, value: pageAnswers(call.name, call.args), url: "https://example.com/" };
    },
  });
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  await browser.recording(5, { action: "start" });
  const screenshots = broker.commands("Page.captureScreenshot").length;
  assert.equal(await browser.selectOption(5, { ref: "e1", values: ["UK"] }), 'Selected "UK" in e1.');
  assert.equal(broker.commands("Page.captureScreenshot").length, screenshots, "the other site is not recorded");
  await assert.rejects(browser.snapshot(5), /Tab 5 shows https:\/\/other\.test\/, which is not on one of the sites/);
});

test("a page found on another site, before Browser heard the tab went there, is neither read nor used", async () => {
  const offSite = { offSite: "https://other.test/landing" };
  const sites = ["example.com"];
  for (const broker of [siteAccessBroker(() => offSite), createFakeBroker({ cdp: { "Runtime.evaluate": { result: { value: offSite } } } })]) {
    const browser = new Browser(broker, { sites });
    assert.match(await browser.claimTab(6), /^You now control tab 6\. .*\nThe tab went to https:\/\/other\.test\/landing, which is not on one of the sites/);
    await assert.rejects(browser.selectOption(6, { ref: "e1", values: ["UK"] }), /Tab 6 shows https:\/\/other\.test\/landing/);
    await assert.rejects(browser.openTab({ url: "https://example.com/", group: "Task" }), /Opened tab 7 .* but then: Tab 7 shows https:\/\/other\.test\/landing/s, "a redirect while the tab opens");
  }
});

test("runOnSite in the page follows the same rule as siteAllowed", () => {
  const sites = ["example.com", "shop.test"];
  for (const url of ["https://example.com/a", "https://www.example.com/", "https://eu.shop.test:8443/", "https://notexample.com/", "https://example.com.evil.test/", "about:blank", "data:text/html,hi", "http://127.0.0.1:8080/"]) {
    const context = { location: new URL(url), document: { title: "T" } };
    vm.runInNewContext(`${PAGE_SCRIPTS}\nresult = globalThis.agentComputerUsePage.runOnSite({ name: "describePage", args: {}, sites: ${JSON.stringify(sites)} })`, context);
    assert.equal("offSite" in context.result, !siteAllowed(url, sites), url);
    assert.deepEqual(context.result.offSite ?? context.result.url, new URL(url).href);
  }
});

test("the Stop button on the page stops the agent until the user lets it claim the tab again", async () => {
  const broker = siteAccessBroker(pageAnswers);
  const browser = new Browser(broker);
  await browser.claimTab(5);
  broker.emit("tab.released", { tabId: 5, reason: "stopped_in_page" });
  await assert.rejects(browser.snapshot(5), /The user stopped agent control of tab 5 with the Stop button on the page\. Ask the user before continuing\. If they agree, take the tab back with tab_claim\./);
  await browser.claimTab(5);
  assert.equal(await browser.snapshot(5), "Page: Title");
});

test("the extension is asked to remove other extensions' frames that keep the debugger out, unless that is turned off", async () => {
  for (const removeExtensionFrames of [true, false]) {
    const broker = createFakeBroker();
    await new Browser(broker, removeExtensionFrames ? {} : { removeExtensionFrames }).evaluate(5, { expression: "1" });
    assert.deepEqual(broker.operations("tabs.attach"), [{ tabId: 5, removeExtensionFrames, sites: null }]);
  }
});
