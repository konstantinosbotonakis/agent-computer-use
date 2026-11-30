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

const scrollY = async () => JSON.parse(await browser.evaluate(tab, { expression: "window.scrollY" }));

// A button far down the page, and a banner fixed over the middle of the window that covers it
// wherever the page is scrolled to.
async function pageWithCoveredButton() {
  await browser.navigate(tab, {
    url: chrome.page(
      "/covered",
      `<!doctype html><body style="margin:0">
        <div style="height:3000px"></div><button id="far" style="display:block;margin:0 auto">Far button</button><div style="height:3000px"></div>
        <div style="position:fixed;left:0;right:0;top:0;bottom:0;background:rgba(0,0,0,.3)">Cookie banner</div>
       </body>`,
    ),
  });
  const snapshot = await browser.snapshot(tab);
  return snapshot.match(/button "Far button" \[ref=(e\d+)\]/)[1];
}

test("scrolling to an element works when something covers it", { skip }, async () => {
  const ref = await pageWithCoveredButton();
  assert.equal(await scrollY(), 0);
  assert.equal(await browser.scroll(tab, { ref }), `Scrolled ${ref} into view.`);
  assert.ok((await scrollY()) > 2000, "the page moved to the button");
});

test("clicking the same covered element still says what covers it", { skip }, async () => {
  const ref = await pageWithCoveredButton();
  await assert.rejects(browser.click(tab, { ref }), /is covered by <div.*Cookie banner/s);
});

test("scrolling to an element that is gone says to take a new snapshot", { skip }, async () => {
  const ref = await pageWithCoveredButton();
  await browser.evaluate(tab, { expression: `document.getElementById("far").remove()` });
  await assert.rejects(browser.scroll(tab, { ref }), /not on the page any more\. Take a new snapshot/);
});
