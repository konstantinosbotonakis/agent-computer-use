import assert from "node:assert/strict";
import { test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { createFakeBroker } from "./fake-broker.mjs";

test("after the user stops the agent on a tab, tools refuse it until the tab is claimed again", async () => {
  const broker = createFakeBroker();
  const browser = new Browser(broker);
  await browser.claimTab(5);

  broker.emit("tab.released", { tabId: 5, reason: "canceled_by_user" });
  for (const run of [() => browser.snapshot(5), () => browser.evaluate(5, { expression: "1" }), () => browser.consoleMessages(5, {})]) {
    await assert.rejects(run(), /user stopped agent control of tab 5.*tab_claim/);
  }
  const attachesBefore = broker.operations("tabs.attach").length;

  // The user says carry on, and the agent claims the tab again.
  await browser.claimTab(5);
  assert.equal(broker.operations("tabs.attach").length, attachesBefore + 1);
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/);
});

test("only a stop by the user is remembered after a release, and a closed tab says it was closed", async () => {
  const broker = createFakeBroker();
  const browser = new Browser(broker);
  await browser.claimTab(5);
  broker.emit("tab.released", { tabId: 5 });
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/, "released by Release all in the popup, not stopped");

  broker.emit("tab.released", { tabId: 8, reason: "canceled_by_user" });
  broker.emit("tab.closed", { tabId: 8 });
  const attachesBefore = broker.operations("tabs.attach").length;
  await assert.rejects(browser.evaluate(8, { expression: "1" }), /Tab 8 was closed, by the user or by the page\. Open a new tab with tab_open\./);
  assert.equal(broker.operations("tabs.attach").length, attachesBefore, "it did not try to attach to the closed tab");
});

// A broker whose next tabs.attach is fresh when attachFresh is true, and whose page scripts can be
// answered by name: pageScript.locateElement = (args) => ({ error: ... }).
function pageBroker(options) {
  const control = { attachFresh: false, pageScript: {} };
  const broker = createFakeBroker({
    ops: { "tabs.attach": () => ({ fresh: control.attachFresh }) },
    cdp: {
      "Runtime.evaluate": ({ expression }) => {
        const name = ["snapshotPage", "locateElement", "describePage"].find((candidate) => expression.includes(`function ${candidate}`));
        const answer = control.pageScript[name]?.() ?? (name === "snapshotPage" ? { text: "Page: T", refCount: 1 } : { title: "Title", url: "https://example.com/" });
        return { result: { value: answer } };
      },
    },
  });
  return { broker, browser: new Browser(broker, options), control };
}

const dialogOpening = { type: "alert", message: "Hello", defaultPrompt: "" };

test("a fresh attach forgets a dialog and the loading state from before", async () => {
  const { broker, browser, control } = pageBroker();
  await browser.claimTab(5);
  broker.cdpEvent(5, "Page.javascriptDialogOpening", dialogOpening);
  await assert.rejects(browser.evaluate(5, { expression: "1" }), /A JavaScript alert is open/);

  control.attachFresh = true;
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/, "the dialog is not remembered after the debugger attached again");

  broker.cdpEvent(5, "Page.frameStartedLoading", { frameId: "main-frame" });
  control.attachFresh = true;
  const started = Date.now();
  await browser.click(5, { ref: "e1" });
  assert.ok(Date.now() - started < 2000, "a click does not wait for a load that the debugger never saw finish");
});

test("a fresh attach clears console messages, because enabling the domains replays them", async () => {
  const { broker, browser, control } = pageBroker();
  await browser.claimTab(5);
  broker.cdpEvent(5, "Log.entryAdded", { entry: { level: "warning", text: "old news" } });
  assert.match(await browser.consoleMessages(5, {}), /old news/);

  control.attachFresh = true;
  assert.match(await browser.consoleMessages(5, {}), /No console messages/);
  const enableOrder = broker.commands().map(([method]) => method).filter((method) => /enable$/.test(method));
  assert.deepEqual(enableOrder.slice(-4), ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"]);
});

test("handle_dialog stops remembering a dialog that is already gone, but keeps it after other failures", async () => {
  const { broker, browser } = pageBroker();
  await browser.claimTab(5);
  broker.cdpEvent(5, "Page.javascriptDialogOpening", dialogOpening);
  const failures = [new Error("No dialog is showing"), new Error("Timed out")];
  broker.request = ((request) => (op, params) => (params?.method === "Page.handleJavaScriptDialog" ? Promise.reject(failures.shift()) : request(op, params)))(broker.request.bind(broker));

  assert.equal(await browser.handleDialog(5, { accept: true }), "No dialog is open.");
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/, "so other tools work again");

  broker.cdpEvent(5, "Page.javascriptDialogOpening", dialogOpening);
  await assert.rejects(browser.handleDialog(5, { accept: true }), /Timed out/);
  await assert.rejects(browser.evaluate(5, { expression: "1" }), /A JavaScript alert is open/, "the dialog may still be open");
});

test("an error about a lost reference says when the connection to the tab was reset", async () => {
  const { browser, control } = pageBroker();
  await browser.claimTab(5);
  await browser.snapshot(5);
  control.pageScript.locateElement = () => ({ error: "Element e1 is not on the page any more. Take a new snapshot." });

  await assert.rejects(browser.click(5, { ref: "e1" }), (error) => error.message.endsWith("Take a new snapshot.") && !/reset/.test(error.message));

  control.attachFresh = true;
  await assert.rejects(browser.click(5, { ref: "e1" }), /Take a new snapshot\. The connection to this tab was reset since that snapshot/);

  control.attachFresh = false;
  await browser.snapshot(5);
  await assert.rejects(browser.click(5, { ref: "e1" }), (error) => !/reset/.test(error.message), "a new snapshot starts clean");
});

test("a reset before any snapshot adds no note", async () => {
  const { browser, control } = pageBroker();
  await browser.claimTab(5);
  control.attachFresh = true;
  control.pageScript.locateElement = () => ({ error: "Element e1 is not on the page any more. Take a new snapshot." });
  await assert.rejects(browser.click(5, { ref: "e1" }), (error) => !/reset/.test(error.message));
});

// openTab waits for the document with Runtime.evaluate calls that carry no context id.
const isReadyStateCheck = ({ expression }) => expression.includes("document.readyState");
const readyState = (readyState, url = "https://example.com/") => ({ result: { value: { readyState, url } } });

test("open_tab asks again when the page replaces its execution context while loading", async () => {
  const replies = [new Error("Execution context was destroyed."), new Error("Cannot find context with specified id"), readyState("loading"), readyState("complete")];
  const broker = createFakeBroker({
    cdp: { "Runtime.evaluate": (params) => (isReadyStateCheck(params) ? (() => { const next = replies.shift(); if (next instanceof Error) throw next; return next; })() : { result: { value: { title: "Title", url: "https://example.com/" } } }) },
  });
  const summary = await new Browser(broker).openTab({ url: "https://example.com/", group: "Task" });
  assert.match(summary, /Opened tab 7 .*"Task"\.\nPage: Title/s);
  assert.equal(replies.length, 0);
});

test("open_tab says the page was still loading, instead of reporting success", async () => {
  const broker = createFakeBroker({ cdp: { "Runtime.evaluate": (params) => (isReadyStateCheck(params) ? readyState("loading") : { result: { value: { title: "T", url: "u" } } }) } });
  const summary = await new Browser(broker, { loadTimeoutMs: 400 }).openTab({ url: "https://example.com/", group: "Task" });
  assert.match(summary, /Opened tab 7 .* The page was still loading after 0\.4 seconds\./s);
});

test("an error after the tab opened names the tab, so the agent can close it", async () => {
  const broker = createFakeBroker({
    cdp: {
      "Runtime.evaluate": (params) => {
        if (isReadyStateCheck(params)) throw new Error("Debugger is not attached to the specified target");
        return {};
      },
    },
  });
  await assert.rejects(
    new Browser(broker).openTab({ url: "https://example.com/", group: "Task" }),
    /Opened tab 7 in the background, in the tab group "Task", but then: Debugger is not attached.*still open.*tab_close/s,
  );
});

test("a navigation that never finishes says so after the time allowed", async () => {
  const broker = createFakeBroker({ cdp: { "Page.navigate": { frameId: "main-frame", loaderId: "L2" } } });
  const browser = new Browser(broker, { loadTimeoutMs: 300 });
  await browser.claimTab(5);
  assert.match(await browser.navigate(5, { url: "https://example.com/slow" }), /The page did not finish loading within 0\.3 seconds\./);
});

test("Chrome's refusal while a page shows another extension's frame tells the agent to open the page again", async () => {
  let blocked = false;
  const refuse = (answer) => () => {
    if (blocked) throw new Error("Cannot access a chrome-extension:// URL of different extension");
    return answer;
  };
  const broker = createFakeBroker({
    ops: { "tabs.attach": refuse({ fresh: false }) },
    cdp: { "Runtime.evaluate": refuse({ result: { value: { title: "Title", url: "https://example.com/" } } }) },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  const advice = /Chrome does not let Agent Computer Use control tab 5 while the page shows a frame of another extension.*tab_open.*a login carries over/;

  blocked = true;
  await assert.rejects(browser.snapshot(5), advice, "refused when the debugger attaches");
  await assert.rejects(new Browser(createFakeBroker({ cdp: { "Runtime.evaluate": refuse({}) } })).claimTab(5), advice, "refused for a command");
});

test("a DevTools error that Chrome passes on as JSON reaches the agent as its message", async () => {
  const broker = createFakeBroker({
    cdp: {
      "Page.navigate": () => {
        throw new Error('{"code":-32000,"message":"Cannot navigate to invalid URL"}');
      },
    },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  await assert.rejects(browser.navigate(5, { url: '"https://example.com/"' }), (error) => error.message === "Cannot navigate to invalid URL");
});

test("wait_for waits for text only as long as it is told", async () => {
  const broker = createFakeBroker(); // the page never has the text
  const browser = new Browser(broker);
  await browser.claimTab(5);
  const started = Date.now();
  await assert.rejects(browser.waitFor(5, { text: "never", seconds: 0.5 }), /Timed out after 0\.5 seconds waiting for "never" to appear\./);
  assert.ok(Date.now() - started < 3000);
});

test("a tab released because it went to a page agents may not control says so", async () => {
  const broker = createFakeBroker();
  const browser = new Browser(broker);
  await browser.claimTab(5);
  broker.emit("tab.released", { tabId: 5, reason: "blocked_address" });
  await assert.rejects(browser.snapshot(5), /Tab 5 went to a page that agents may not control.*released.*Open a new tab/);
  assert.equal(broker.operations("tabs.attach").length, 1, "it did not try to attach again");
});

test("Network.enable asks Chrome to keep almost no response data, which is never read", async () => {
  const { broker, browser, control } = pageBroker();
  control.attachFresh = true;
  await browser.claimTab(5);
  assert.deepEqual(broker.commands("Network.enable"), [["Network.enable", { maxTotalBufferSize: 100_000, maxResourceBufferSize: 50_000 }]]);
});

const evaluating = (value) => createFakeBroker({ cdp: { "Runtime.evaluate": { result: { type: typeof value, value } } } });

test("evaluate cuts a huge result and says how much there was", async () => {
  const text = await new Browser(evaluating("w".repeat(100_000))).evaluate(5, { expression: "big()" });
  assert.ok(text.startsWith('"' + "w".repeat(40_000 - 1)), "the start of the value is there");
  assert.match(text, /\[The result was 100002 characters, and is cut at 40000\. Return less/);
  assert.ok(text.length < 40_300);
});

test("evaluate leaves an ordinary result alone", async () => {
  assert.equal(await new Browser(evaluating({ a: 1 })).evaluate(5, { expression: "x" }), JSON.stringify({ a: 1 }, null, 2));
  assert.equal(await new Browser(evaluating("w".repeat(39_000))).evaluate(5, { expression: "x" }), JSON.stringify("w".repeat(39_000), null, 2));
});

test("a long console message is cut to 2000 characters, whichever way it was logged", async () => {
  const { broker, browser } = pageBroker();
  await browser.claimTab(5);
  broker.cdpEvent(5, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "a".repeat(5000) }] });
  broker.cdpEvent(5, "Log.entryAdded", { entry: { level: "error", text: "b".repeat(3000), url: "u" } });
  broker.cdpEvent(5, "Runtime.exceptionThrown", { exceptionDetails: { text: "c".repeat(2500), lineNumber: 0 } });
  const lines = (await browser.consoleMessages(5, {})).split("\n");
  assert.deepEqual(lines.map((line) => line.length), [
    "[log] ".length + 2000 + "… [3000 more characters]".length,
    "[error] ".length + 2000 + "… [1000 more characters]".length + " (u)".length,
    "[error] ".length + 2000 + "… [500 more characters]".length,
  ]);
});

test("too many console messages keep the newest and count the rest", async () => {
  const { broker, browser } = pageBroker();
  await browser.claimTab(5);
  for (let number = 0; number < 100; number++) {
    broker.cdpEvent(5, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: `message ${number} ` + "m".repeat(1900) }] });
  }
  const text = await browser.consoleMessages(5, {});
  assert.ok(text.length <= 40_200, `${text.length} characters`);
  assert.match(text, /^\[\d+ older messages left out, to keep this under 40000 characters\.\]\n/);
  assert.match(text, /message 99 /, "the newest message is kept");
  assert.doesNotMatch(text, /message 0 /);
  const omitted = Number(text.match(/^\[(\d+) older/)[1]);
  assert.equal(omitted + text.split("\n").length - 1, 100, "every message is either shown or counted");
});

test("a few console messages are shown whole with no note", async () => {
  const { broker, browser } = pageBroker();
  await browser.claimTab(5);
  broker.cdpEvent(5, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "hello" }] });
  assert.equal(await browser.consoleMessages(5, {}), "[log] hello");
});

test("when even the newest line is longer than the limit, it is cut instead of leaving nothing", async () => {
  const { broker, browser } = pageBroker();
  await browser.claimTab(5);
  broker.cdpEvent(5, "Network.requestWillBeSent", { requestId: "a", type: "XHR", request: { method: "GET", url: "https://example.com/short" } });
  broker.cdpEvent(5, "Network.requestWillBeSent", { requestId: "b", type: "XHR", request: { method: "GET", url: "https://example.com/" + "x".repeat(50_000) } });
  const text = await browser.networkRequests(5, {});
  assert.match(text, /^\[1 older requests left out, to keep this under 40000 characters\.\]\nGET pending https:\/\/example\.com\/x+… \[\d+ more characters\]$/);
  assert.ok(text.length < 40_200);

  const only = pageBroker();
  await only.browser.claimTab(5);
  only.broker.cdpEvent(5, "Network.requestWillBeSent", { requestId: "b", type: "XHR", request: { method: "GET", url: "https://example.com/" + "x".repeat(50_000) } });
  const alone = await only.browser.networkRequests(5, {});
  assert.doesNotMatch(alone, /older/, "nothing was left out before it");
  assert.match(alone, /^GET pending https:\/\/example\.com\/x+… \[\d+ more characters\]$/);
});

test("what Browser tells the agent names tab_claim only when that tool is on", async () => {
  for (const [claim, expected] of [[true, /Ask the user before continuing\. If they agree, take the tab back with tab_claim\./], [false, /Ask the user before continuing\.$/]]) {
    const broker = createFakeBroker();
    const browser = new Browser(broker, { claim });
    await browser.claimTab(5);
    broker.emit("tab.released", { tabId: 5, reason: "canceled_by_user" });
    await assert.rejects(browser.snapshot(5), (error) => expected.test(error.message) && (claim || !/tab_claim/.test(error.message)));
  }
});

test("the note on a cut snapshot names evaluate only when that tool is on", async () => {
  for (const [evaluate, note] of [
    [true, "[Snapshot truncated at 40000 characters. Use find to look for an element, page_text or evaluate to read the rest, or scroll.]"],
    [false, "[Snapshot truncated at 40000 characters. Use find to look for an element, page_text to read the rest, or scroll.]"],
  ]) {
    const { browser, control } = pageBroker({ evaluate });
    await browser.claimTab(5);
    control.pageScript.snapshotPage = () => ({ text: "Page: T\n- button \"A\" [ref=e1]", refCount: 1, truncated: true });
    assert.equal(await browser.snapshot(5), `Page: T\n- button "A" [ref=e1]\n${note}`);
    control.pageScript.snapshotPage = () => ({ text: "Page: T", refCount: 0, truncated: false });
    assert.equal(await browser.snapshot(5), "Page: T", "no note when nothing was cut");
  }
});
