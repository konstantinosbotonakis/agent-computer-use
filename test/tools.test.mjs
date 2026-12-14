import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import zlib from "node:zlib";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { animatedPng } from "../src/apng.mjs";
import { Browser, parseSites, siteAllowed } from "../src/browser.mjs";
import { runOnSite } from "../src/page-scripts.mjs";
import { createFakeBroker, pageFunctionOf } from "./fake-broker.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const CLI = fileURLToPath(new URL("../bin/agent-computer-use.mjs", import.meta.url));
const mainFrame = (url) => ({ frame: { id: "main-frame", loaderId: "L", url } });

test("AGENT_COMPUTER_USE_SITES lists sites, and a site includes its subdomains", () => {
  assert.equal(parseSites(undefined), null);
  assert.equal(parseSites(" , "), null);
  const sites = parseSites("Example.com, *.shop.test  admin.local.");
  assert.deepEqual(sites, ["example.com", "shop.test", "admin.local"]);
  assert.equal(siteAllowed("https://example.com/a", sites), true);
  assert.equal(siteAllowed("https://www.example.com/a", sites), true);
  assert.equal(siteAllowed("https://eu.shop.test:8443/", sites), true);
  assert.equal(siteAllowed("https://notexample.com/", sites), false, "only whole names");
  assert.equal(siteAllowed("https://example.com.evil.test/", sites), false);
  assert.equal(siteAllowed("about:blank", sites), true);
  assert.equal(siteAllowed("data:text/html,hi", sites), false, "a data: page can run any script");
  assert.equal(siteAllowed("data:text/html,hi", null), true);
  assert.equal(siteAllowed("not an address", sites), false);
  assert.equal(siteAllowed("https://anything.test/", null), true, "no list allows every site");
});

test("with sites set, tools refuse other sites, and navigate leads a tab back", async () => {
  let attaches = 0;
  const history = { currentIndex: 1, entries: [{ id: 1, url: "https://other.test/before" }, { id: 2, url: "https://example.com/" }, { id: 3, url: "https://example.com/next" }] };
  // Chrome reports where the tab went, as it would.
  const navigated = ({ url }) => {
    broker.cdpEvent(5, "Page.frameNavigated", mainFrame(url));
    return { frameId: "main-frame" };
  };
  const broker = createFakeBroker({
    ops: { "tabs.attach": () => ({ fresh: attaches++ === 0 }) },
    cdp: { "Page.getFrameTree": { frameTree: { frame: { id: "main-frame", url: "https://example.com/" } } }, "Page.navigate": navigated, "Page.getNavigationHistory": history },
  });
  const browser = new Browser(broker, { sites: ["example.com"] });
  await assert.rejects(browser.openTab({ url: "https://other.test/", group: "Task" }), /https:\/\/other\.test\/ is not on one of the sites in AGENT_COMPUTER_USE_SITES \(example\.com\)/);
  assert.equal(broker.operations("tabs.open").length, 0, "no tab was opened");

  await browser.claimTab(5);
  broker.cdpEvent(5, "Runtime.executionContextCreated", { context: { id: 6, auxData: { frameId: "main-frame", isDefault: true } } });
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/, "an allowed page works");
  await assert.rejects(browser.navigate(5, { action: "back" }), /https:\/\/other\.test\/before is not on one of the sites/, "history leads only to allowed sites");
  assert.equal(broker.commands("Page.navigateToHistoryEntry").length, 0);
  broker.cdpEvent(5, "Page.frameNavigated", mainFrame("https://other.test/landing"));
  await assert.rejects(browser.evaluate(5, { expression: "1" }), /Tab 5 shows https:\/\/other\.test\/landing, which is not on one of the sites in AGENT_COMPUTER_USE_SITES \(example\.com\)\. Navigate back/);
  await assert.rejects(browser.navigate(5, { action: "reload" }), /Tab 5 shows https:\/\/other\.test\/landing/, "a reload stays on the other site");
  assert.equal(broker.commands("Page.reload").length, 0);
  await assert.rejects(browser.navigate(5, { url: "https://other.test/more" }), /not on one of the sites/);
  assert.match(await browser.navigate(5, { url: "https://example.com/home" }), /Page:/, "navigate may lead it back");
});

test("an action that leads off the allowed sites reports only where it went", async () => {
  const broker = createFakeBroker({
    cdp: {
      "Page.getFrameTree": { frameTree: { frame: { id: "main-frame", url: "https://example.com/" } } },
      // The allowed page redirects to another site.
      "Page.navigate": () => {
        broker.cdpEvent(5, "Page.frameNavigated", mainFrame("https://other.test/landing"));
        return { frameId: "main-frame" };
      },
    },
  });
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  await browser.recording(5, { action: "start" });
  const evaluations = broker.commands("Runtime.evaluate").length;
  const screenshots = broker.commands("Page.captureScreenshot").length;
  assert.equal(
    await browser.navigate(5, { url: "https://example.com/go" }),
    "Navigation finished.\nThe tab went to https://other.test/landing, which is not on one of the sites in AGENT_COMPUTER_USE_SITES (example.com). Navigate back to one of them, or close the tab.",
  );
  assert.equal(broker.commands("Runtime.evaluate").length, evaluations, "nothing of the page was read");
  assert.equal(broker.commands("Page.captureScreenshot").length, screenshots, "or recorded");
});

test("runOnSite in the page follows the same rule as siteAllowed", () => {
  const sites = ["example.com", "shop.test"];
  for (const url of ["https://example.com/a", "https://www.example.com/", "https://eu.shop.test:8443/", "https://notexample.com/", "https://example.com.evil.test/", "about:blank", "data:text/html,hi", "http://127.0.0.1:8080/"]) {
    const result = JSON.parse(JSON.stringify(vm.runInNewContext(`(${runOnSite})(() => ({ ran: true }), {}, ${JSON.stringify(sites)})`, { location: new URL(url) })));
    assert.deepEqual(result, siteAllowed(url, sites) ? { ran: true } : { offSite: new URL(url).href }, url);
  }
});

test("a page that went to another site after the last check is neither read nor pictured", async () => {
  let landed = false;
  const broker = createFakeBroker({
    cdp: {
      "Page.getFrameTree": { frameTree: { frame: { id: "main-frame", url: "https://example.com/" } } },
      // runOnSite finds the page elsewhere, before Chrome's event about it has arrived.
      "Runtime.evaluate": ({ expression }) => ({ result: { value: landed && pageFunctionOf(expression) ? { offSite: "https://other.test/landing" } : { title: "T", url: "https://example.com/" } } }),
      // And a screenshot is taken just as the tab gets there.
      "Page.captureScreenshot": () => {
        broker.cdpEvent(5, "Page.frameNavigated", mainFrame("https://other.test/pictured"));
        return { data: "iVBORw0KGgo=" };
      },
    },
  });
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  assert.match(broker.commands("Runtime.evaluate").at(-1)[1].expression, /, \["example\.com"\]\)$/, "the page is given the sites");
  landed = true;
  await assert.rejects(browser.snapshot(5), /Tab 5 shows https:\/\/other\.test\/landing, which is not on one of the sites/);
  broker.cdpEvent(5, "Page.frameNavigated", mainFrame("https://example.com/back"));
  landed = false;
  await assert.rejects(browser.screenshot(5, {}), /Tab 5 shows https:\/\/other\.test\/pictured/);
});

test("with sites set, evaluate runs only in the script context of the page that was checked", async () => {
  let attaches = 0;
  const broker = createFakeBroker({
    ops: { "tabs.attach": () => ({ fresh: attaches++ === 0 }) },
    cdp: {
      "Page.getFrameTree": { frameTree: { frame: { id: "main-frame", url: "https://example.com/" } } },
      "Runtime.evaluate": ({ contextId }) => {
        // Context 7 is gone: the page navigated before Chrome's event about it arrived.
        if (contextId === 7) throw new Error("Cannot find context with specified id");
        return { result: { type: "number", value: 2 } };
      },
    },
  });
  const context = (id, frameId, isDefault) => broker.cdpEvent(5, "Runtime.executionContextCreated", { context: { id, auxData: { frameId, isDefault } } });
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  await assert.rejects(browser.evaluate(5, { expression: "1 + 1" }), /Tab 5 has not said yet which script context is its page's/);
  context(6, "main-frame", true);
  context(8, "main-frame", false);
  context(9, "child-frame", true);
  assert.equal(await browser.evaluate(5, { expression: "1 + 1" }), "2");
  assert.equal(broker.commands("Runtime.evaluate").at(-1)[1].contextId, 6, "the page's own context, not an isolated world's or a frame's");
  context(7, "main-frame", true);
  await assert.rejects(browser.evaluate(5, { expression: "1 + 1" }), /Tab 5 went to another page as the expression was sent, so it did not run\./);

  broker.cdpEvent(5, "Page.frameNavigated", mainFrame("https://example.com/next"));
  await assert.rejects(browser.evaluate(5, { expression: "1 + 1" }), /has not said yet/, "the old page's context does not count for the new page");

  const anywhere = createFakeBroker();
  await new Browser(anywhere).evaluate(5, { expression: "1 + 1" });
  assert.equal(anywhere.commands("Runtime.evaluate").at(-1)[1].contextId, undefined, "without sites, the page's current context");
});

test("what a page on another site logs, requests or downloads is not kept for later", async () => {
  const broker = createFakeBroker({ cdp: { "Page.getFrameTree": { frameTree: { frame: { id: "main-frame", url: "https://example.com/" } } } } });
  const browser = new Browser(broker, { sites: ["example.com"] });
  await browser.claimTab(5);
  const visit = (page) => {
    // The navigation's own request comes first, while the tab still shows the page it leaves.
    broker.cdpEvent(5, "Network.requestWillBeSent", { requestId: `${page}-page`, type: "Document", frameId: "main-frame", request: { method: "GET", url: `https://${page}/` } });
    broker.cdpEvent(5, "Page.frameNavigated", mainFrame(`https://${page}/`));
    broker.cdpEvent(5, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: `log on ${page}` }] });
    broker.cdpEvent(5, "Network.requestWillBeSent", { requestId: page, type: "Fetch", request: { method: "GET", url: `https://${page}/api` } });
    broker.cdpEvent(5, "Page.downloadWillBegin", { guid: page, url: `https://${page}/file.zip`, suggestedFilename: `${page}.zip` });
  };
  visit("other.test");
  visit("example.com");
  const kept = [await browser.consoleMessages(5, {}), await browser.networkRequests(5, {}), await browser.downloads(5, {})].join("\n");
  assert.doesNotMatch(kept, /other\.test/);
  assert.match(kept, /log on example\.com[\s\S]*example\.com\/api[\s\S]*example\.com\.zip/);
});

// A page whose drag Chrome hands over with data, and whose page functions answer by name.
function dragBroker(data, cdp = {}) {
  const broker = createFakeBroker({
    cdp: {
      "Runtime.evaluate": ({ expression }) => ({ result: { value: pageFunctionOf(expression) === "locateElement" ? { x: 10, y: 20 } : { title: "T", url: "https://example.com/" } } }),
      "Input.dispatchMouseEvent": ({ type, buttons }) => {
        if (type === "mouseMoved" && buttons === 1) broker.cdpEvent(5, "Input.dragIntercepted", { data });
        return {};
      },
      ...cdp,
    },
  });
  return broker;
}

test("drag drops what Chrome handed over", async () => {
  const data = { items: [{ mimeType: "text/plain", data: "card-7" }], dragOperationsMask: 1 };
  const broker = dragBroker(data);
  const browser = new Browser(broker);
  await browser.claimTab(5);
  await browser.drag(5, { from: "e1", to: "e2" });
  const drops = broker.commands("Input.dispatchDragEvent").map(([, params]) => params);
  assert.deepEqual(drops.map(({ type }) => type), ["dragEnter", "dragOver", "drop"]);
  assert.deepEqual(drops[2].data, data);
});

test("a drop that fails cancels the drag, so the page does not wait for it, and gives the drag back to Chrome", async () => {
  const broker = dragBroker({ items: [{ mimeType: "text/plain", data: "card-7" }], dragOperationsMask: 1 }, {
    "Input.dispatchDragEvent": ({ type }) => {
      if (type === "drop") throw new Error("Chrome refused the drop");
      return {};
    },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  await assert.rejects(browser.drag(5, { from: "e1", to: "e2" }), /refused the drop/);
  assert.deepEqual(broker.commands("Input.dispatchDragEvent").map(([, { type }]) => type), ["dragEnter", "dragOver", "drop", "dragCancel"]);
  assert.deepEqual(broker.commands("Input.setInterceptDrags").at(-1), ["Input.setInterceptDrags", { enabled: false }]);
});

test("two uploads to one tab take turns, so their files do not mix", async () => {
  const folder = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-upload-"));
  try {
    const files = ["a.txt", "b.txt"].map((name) => path.join(folder, name));
    for (const file of files) fs.writeFileSync(file, file);
    const broker = createFakeBroker();
    const browser = new Browser(broker);
    await browser.claimTab(5);
    const before = broker.commands("Runtime.evaluate").length;
    await Promise.all(files.map((file) => browser.uploadFile(5, { paths: [file] })));
    const order = broker.commands("Runtime.evaluate").slice(before).map(([, { expression }]) => pageFunctionOf(expression));
    const one = ["chooseFileInput", "receiveFilePart", "putChosenFiles", "describePage"];
    assert.deepEqual(order, [...one, ...one]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("an extension older than the MCP server says to run install again", async () => {
  const broker = createFakeBroker({
    cdp: {
      "Emulation.setDeviceMetricsOverride": () => {
        throw new Error("The DevTools command Emulation.setDeviceMetricsOverride is not allowed. Agent Computer Use only sends the commands its tools need.");
      },
    },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  await assert.rejects(browser.setViewport(5, { width: 400, height: 800 }), /is not allowed\..*older than this MCP server\. Run the install command again/);
});

test("viewport is applied again when the debugger attaches afresh, because Chrome forgets it", async () => {
  let fresh = false;
  const broker = createFakeBroker({ ops: { "tabs.attach": () => ({ fresh }) } });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  await browser.setViewport(5, { width: 390, height: 844, mobile: true });
  assert.equal(broker.commands("Emulation.setDeviceMetricsOverride").length, 1);
  fresh = true;
  await browser.evaluate(5, { expression: "1" });
  assert.deepEqual(broker.commands("Emulation.setDeviceMetricsOverride")[1], ["Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 0 }]);
  fresh = false;
  await browser.setViewport(5, {});
  assert.equal(broker.commands("Emulation.clearDeviceMetricsOverride").length, 1);
});

test("downloads waits for a download, and finds the file in Downloads under the name Chrome gave it", async () => {
  const home = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-home-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    fs.mkdirSync(path.join(home, "Downloads"));
    const old = path.join(home, "Downloads", "report.pdf");
    fs.writeFileSync(old, "an older download of the same name");
    fs.utimesSync(old, new Date("2020-01-01"), new Date("2020-01-01"));
    const broker = createFakeBroker();
    const browser = new Browser(broker);
    await browser.claimTab(5);
    broker.cdpEvent(5, "Page.downloadWillBegin", { guid: "g", url: "https://example.com/report.pdf", suggestedFilename: "report.pdf" });
    broker.cdpEvent(5, "Page.downloadProgress", { guid: "g", totalBytes: 3_000_000, receivedBytes: 1_000_000, state: "inProgress" });
    assert.equal(await browser.downloads(5, {}), "- report.pdf: downloading, 1.0 MB of 3.0 MB. From https://example.com/report.pdf");
    setTimeout(() => {
      fs.writeFileSync(path.join(home, "Downloads", "report (1).pdf"), Buffer.alloc(3_000_000));
      broker.cdpEvent(5, "Page.downloadProgress", { guid: "g", totalBytes: 3_000_000, receivedBytes: 3_000_000, state: "completed" });
    }, 300);
    const started = Date.now();
    const listed = await browser.downloads(5, { seconds: 5 });
    assert.ok(Date.now() - started < 3000, "it returned once the download finished");
    assert.equal(listed, `- report.pdf: finished, 3.0 MB, saved as ${path.join(home, "Downloads", "report (1).pdf")}. From https://example.com/report.pdf`);

    // Downloaded again: two recent files fit, so neither is named.
    fs.writeFileSync(path.join(home, "Downloads", "report (2).pdf"), Buffer.alloc(3_000_000));
    broker.cdpEvent(5, "Page.downloadWillBegin", { guid: "h", url: "https://example.com/report.pdf", suggestedFilename: "report.pdf" });
    broker.cdpEvent(5, "Page.downloadProgress", { guid: "h", totalBytes: 3_000_000, receivedBytes: 3_000_000, state: "completed" });
    assert.match(await browser.downloads(5, {}), /- report\.pdf: finished, 3\.0 MB, in the folder Chrome saves downloads to\. From/);
  } finally {
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a tab keeps its 50 newest downloads", async () => {
  const broker = createFakeBroker();
  const browser = new Browser(broker);
  await browser.claimTab(5);
  for (let index = 1; index <= 55; index++) {
    broker.cdpEvent(5, "Page.downloadWillBegin", { guid: `g${index}`, url: `https://example.com/${index}`, suggestedFilename: `file-${index}.txt` });
    broker.cdpEvent(5, "Page.downloadProgress", { guid: `g${index}`, totalBytes: 0, receivedBytes: 0, state: "canceled" });
  }
  const lines = (await browser.downloads(5, {})).split("\n");
  assert.equal(lines.length, 50);
  assert.match(lines[0], /^- file-6\.txt: canceled/);
});

async function startServer(t, capabilities, onQuestion) {
  const stateDir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const client = new Client({ name: "test", version: "1" }, { capabilities });
  if (onQuestion) client.setRequestHandler(ElicitRequestSchema, onQuestion);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir } }));
  t.after(async () => {
    await client.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  return client;
}

test("ask_user asks through the agent app and returns the answer", async (t) => {
  const asked = [];
  const client = await startServer(t, { elicitation: {} }, ({ params }) => {
    asked.push(params);
    return { action: "accept", content: { answer: "Use the EU store" } };
  });
  const result = await client.callTool({ name: "ask_user", arguments: { question: "Which store?", choices: ["Use the EU store", "Use the UK store"] } });
  assert.equal(result.content[0].text, "The user answered: Use the EU store");
  assert.equal(asked[0].message, "Which store?");
  assert.deepEqual(asked[0].requestedSchema.properties.answer.enum, ["Use the EU store", "Use the UK store"]);

  const declined = await startServer(t, { elicitation: {} }, () => ({ action: "decline" }));
  assert.equal((await declined.callTool({ name: "ask_user", arguments: { question: "Go on?" } })).content[0].text, "The user declined to answer.");
});

test("ask_user says so when the agent app cannot show questions", async (t) => {
  const client = await startServer(t, {});
  const result = await client.callTool({ name: "ask_user", arguments: { question: "Which store?" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /cannot show questions from MCP servers/);
});

test("animatedPng puts PNG frames together with valid chunks and checksums", () => {
  const crc = (buffer) => {
    let value = 0xffffffff;
    for (const byte of buffer) {
      value ^= byte;
      for (let k = 0; k < 8; k++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunkOf = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  // A 2×1 RGB image of one colour.
  const pngOf = (red) => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(2, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 2;
    const pixels = zlib.deflateSync(Buffer.from([0, red, 0, 0, red, 0, 0]));
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunkOf("IHDR", header), chunkOf("IDAT", pixels), chunkOf("IEND", Buffer.alloc(0))]);
  };
  const animated = animatedPng([{ png: pngOf(255), delayMs: 700 }, { png: pngOf(0), delayMs: 2000 }]);
  const chunks = [];
  for (let offset = 8; offset < animated.length; ) {
    const length = animated.readUInt32BE(offset);
    const type = animated.toString("ascii", offset + 4, offset + 8);
    assert.equal(animated.readUInt32BE(offset + 8 + length), crc(animated.subarray(offset + 4, offset + 8 + length)), type + " checksum");
    chunks.push({ type, data: animated.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  assert.deepEqual(chunks.map(({ type }) => type), ["IHDR", "acTL", "fcTL", "IDAT", "fcTL", "fdAT", "IEND"]);
  assert.equal(chunks[1].data.readUInt32BE(0), 2, "two frames");
  assert.deepEqual([chunks[2].data.readUInt32BE(0), chunks[4].data.readUInt32BE(0), chunks[5].data.readUInt32BE(0)], [0, 1, 2], "sequence numbers");
  assert.deepEqual([chunks[2].data.readUInt16BE(20), chunks[4].data.readUInt16BE(20)], [700, 2000], "delays in milliseconds");
});
