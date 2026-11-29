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

// Width and height of a PNG or JPEG image, read from its headers.
function imageSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.subarray(1, 4).toString() === "PNG") return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  for (let offset = 2; offset < bytes.length; ) {
    const marker = bytes[offset + 1];
    if (bytes[offset] === 0xff && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  throw new Error("not a PNG or JPEG");
}

const tallPage = (height) => browser.navigate(tab, { url: chrome.page("/tall", `<!doctype html><body style="margin:0"><div style="width:700px;height:${height}px;background:linear-gradient(red,blue)"></div></body>`) });

test("a full page screenshot is a jpeg by default, and a png when asked for", { skip }, async () => {
  await tallPage(1500);
  const jpeg = await browser.screenshot(tab, { fullPage: true });
  assert.equal(jpeg.mimeType, "image/jpeg");
  const size = imageSize(jpeg.data);
  assert.equal(size.height, 1500, "a page that fits is not scaled");
  assert.ok(size.width >= 700 && size.width <= 800, `width ${size.width}`);
  const png = await browser.screenshot(tab, { fullPage: true, format: "png" });
  assert.equal(png.mimeType, "image/png");
  assert.equal(imageSize(png.data).height, 1500);
  assert.equal((await browser.screenshot(tab, {})).mimeType, "image/png", "the visible part is still a png by default");
});

test("a very long page is scaled down to at most 8000 pixels on a side", { skip }, async () => {
  await tallPage(30_000);
  const { width, height } = imageSize((await browser.screenshot(tab, { fullPage: true })).data);
  assert.ok(height <= 8000 && height >= 7900, `height ${height}`);
  assert.ok(width < 800, "scaled by the same amount");
});

test("the limit counts device pixels, so a high density display is scaled down more", { skip }, async () => {
  await chrome.sendToTab(tab, "Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 2, mobile: false });
  try {
    await tallPage(6000); // 12000 device pixels
    const { height } = imageSize((await browser.screenshot(tab, { fullPage: true })).data);
    assert.ok(height <= 8000 && height >= 7900, `height ${height}`);
  } finally {
    await chrome.sendToTab(tab, "Emulation.clearDeviceMetricsOverride", {});
  }
});
