import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { ChromeFixture, findChrome } from "./headless-chrome.mjs";

const skip = findChrome() ? false : "no Chrome, Chromium or Edge found (set CHROME_PATH)";
let chrome;
let browser;
let tab;
let evaluateBytes = 0; // what the page's answers to Runtime.evaluate weighed, in total

before(async () => {
  if (skip) return;
  chrome = await ChromeFixture.start();
  const request = chrome.broker.request;
  chrome.broker.request = async (op, params) => {
    const result = await request(op, params);
    if (op === "cdp.send" && params.method === "Runtime.evaluate") evaluateBytes += JSON.stringify(result).length;
    return result;
  };
  browser = new Browser(chrome.broker);
  tab = await chrome.newTab();
  await browser.claimTab(tab);
});
after(() => chrome?.close());

const open = (body) => browser.navigate(tab, { url: chrome.page("/page", `<!doctype html><title>T</title><body>${body}</body>`) });

test("wait_for sees text appear and disappear", { skip }, async () => {
  await open(`<p id="p">loading</p><script>setTimeout(() => (document.getElementById("p").textContent = "all ready"), 400)</script>`);
  assert.match(await browser.waitFor(tab, { text: "all ready" }), /"all ready" is on the page/);
  await open(`<p id="p">spinner</p><script>setTimeout(() => document.getElementById("p").remove(), 400)</script>`);
  assert.match(await browser.waitFor(tab, { textGone: "spinner" }), /"spinner" is no longer on the page/);
});

test("wait_for with text and textGone returns for whichever happens", { skip }, async () => {
  await open(`<p>already here</p>`);
  assert.match(await browser.waitFor(tab, { text: "already here", textGone: "never there" }), /"already here" is on the page/);
  assert.match(await browser.waitFor(tab, { text: "nothing", textGone: "never there" }), /"never there" is no longer on the page/);
});

test("wait_for does not send the page's text to the agent on every check", { skip }, async () => {
  await open(`<p>${"lorem ipsum ".repeat(100_000)}</p><p id="p">waiting</p><script>setTimeout(() => (document.getElementById("p").textContent = "done"), 1000)</script>`);
  evaluateBytes = 0;
  await browser.waitFor(tab, { text: "done" });
  assert.ok(evaluateBytes < 5_000, `answers weighed ${evaluateBytes} bytes for a page of over a megabyte of text`);
});
