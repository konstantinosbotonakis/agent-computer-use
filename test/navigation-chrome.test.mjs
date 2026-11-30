import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { ChromeFixture, findChrome } from "./headless-chrome.mjs";

const skip = findChrome() ? false : "no Chrome, Chromium or Edge found (set CHROME_PATH)";
let chrome;
let browser;
let tab;

before(async () => {
  if (skip) return;
  chrome = await ChromeFixture.start();
  browser = new Browser(chrome.broker);
  tab = await chrome.newTab();
  await browser.claimTab(tab);
});
after(() => chrome?.close());

const evaluate = async (expression) => JSON.parse(await browser.evaluate(tab, { expression }));

test("navigate returns after a slow page has loaded", { skip }, async () => {
  const url = chrome.page("/slow", "<title>Slow</title><p>done</p>", { delay: 400 });
  const summary = await browser.navigate(tab, { url });
  assert.match(summary, /Page: Slow/);
  assert.equal(await evaluate("document.readyState"), "complete");
});

test("a change within an iframe does not end the wait for the page", { skip }, async () => {
  // The iframe changes its own address while the page is still waiting for a slow script.
  chrome.pages.set("/slow.js", { body: "window.slowScriptRan = true", delay: 800, headers: { "content-type": "text/javascript" } });
  const url = chrome.page(
    "/frames",
    `<title>Frames</title><iframe id="f" src="about:blank"></iframe>
     <script>setTimeout(() => document.getElementById("f").contentWindow.history.pushState({}, "", "#inner"), 150)</script>
     <script src="/slow.js"></script>`,
  );
  await browser.navigate(tab, { url });
  assert.equal(await evaluate("window.slowScriptRan === true && document.readyState"), "complete", "it waited for the page, not just the iframe");
});

test("a #fragment change returns at once, and reload and back wait for the page again", { skip }, async () => {
  const url = chrome.page("/page", "<title>Page</title>", { delay: 300 });
  await browser.navigate(tab, { url });
  let started = Date.now();
  await browser.navigate(tab, { url: `${url}#part` });
  assert.ok(Date.now() - started < 3000, "no 30 second wait for a same-document navigation");
  assert.equal(await evaluate("location.hash"), "#part");

  started = Date.now();
  await browser.navigate(tab, { action: "reload" });
  assert.ok(Date.now() - started >= 250, "reload waited for the slow page");
  assert.equal(await evaluate("document.readyState"), "complete");

  const other = chrome.page("/other", "<title>Other</title>", { delay: 300 });
  await browser.navigate(tab, { url: other });
  await browser.navigate(tab, { action: "back" });
  assert.equal(await evaluate("document.readyState"), "complete");
  assert.match(await evaluate("location.href"), /#part$|\/page/);
});
