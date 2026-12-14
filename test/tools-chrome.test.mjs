import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { ChromeFixture, findChrome } from "./headless-chrome.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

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

const open = (body, { pathname = "/page", head = "" } = {}) =>
  browser.navigate(tab, { url: chrome.page(pathname, `<!doctype html><meta charset="utf-8">${head}<title>T</title><body>${body}</body>`) });
const evaluate = async (expression) => JSON.parse(await browser.evaluate(tab, { expression }));
const refOf = (line) => line.match(/\[ref=(e\d+)\]/)[1];

test("find lists the elements with a role and a name, and its references work with the other tools", { skip }, async () => {
  await open(`<button onclick="document.title='saved'">Save draft</button><button>Cancel</button>
    <label>Email <input id="email"></label><input placeholder="Search the shop"><h2>Saved items</h2>`);
  const buttons = (await browser.find(tab, { role: "button", name: "SAVE" })).split("\n");
  assert.equal(buttons[0], "1 element has role button and a name containing \"save\":");
  assert.match(buttons[1], /^- button "Save draft" \[ref=e\d+\]$/);
  await browser.click(tab, { ref: refOf(buttons[1]) });
  assert.equal(await evaluate("document.title"), "saved");

  assert.match(await browser.find(tab, { name: "email" }), /- textbox "Email" \[ref=e\d+\]/, "by label");
  await open(`<label for="first">First<br>name</label><input id="first">`);
  assert.match(await browser.find(tab, { name: "first name" }), /- textbox "First name" \[ref=e\d+\]/, "a label with a line break in it");
  await open(`<button onclick="document.title='saved'">Save draft</button><button>Cancel</button>
    <label>Email <input id="email"></label><input placeholder="Search the shop"><h2>Saved items</h2>`);
  assert.match(await browser.find(tab, { name: "search the" }), /- textbox "Search the shop" \[ref=e\d+\]/, "by placeholder");
  assert.match(await browser.find(tab, { role: "heading", name: "saved" }), /- heading "Saved items" \[level=2\]/);
  assert.equal(await browser.find(tab, { role: "checkbox" }), "Nothing on the page has role checkbox. Take a snapshot to see what there is.");
});

test("with sites set, evaluate works in each allowed page, across a change of site", { skip }, async () => {
  const kept = new Browser(chrome.broker, { sites: ["127.0.0.1", "localhost"] });
  await kept.claimTab(tab);
  for (const origin of [chrome.origin, chrome.origin.replace("127.0.0.1", "localhost"), chrome.origin]) {
    await kept.navigate(tab, { url: origin + chrome.page("/kept", "<title>Kept</title>").slice(chrome.origin.length) });
    assert.equal(await kept.evaluate(tab, { expression: "location.host" }), JSON.stringify(new URL(origin).host));
  }
});

test("find shows the first 50 matches and says how many there are", { skip }, async () => {
  await open(Array.from({ length: 70 }, (_, index) => `<a href="#${index}">Item ${index}</a>`).join(" "));
  const lines = (await browser.find(tab, { role: "link", name: "item" })).split("\n");
  assert.equal(lines[0], "70 elements have role link and a name containing \"item\". These are the first 50. Search more narrowly to see the others.");
  assert.equal(lines.length, 51);
});

test("find matches containers and headings too, and gives them references after the snapshot's", { skip }, async () => {
  await open(`<main><div role="dialog" aria-label="Sign in"><h2>Welcome back</h2><button onclick="document.title='closed'">Close</button></div></main>`);
  const close = refOf(await browser.snapshot(tab));
  assert.match(await browser.find(tab, { role: "dialog" }), /^1 element has role dialog:\n- dialog "Sign in" \[ref=e2\]$/);
  assert.equal(await browser.pageText(tab, { ref: "e2" }), "Welcome back\nClose", "the dialog's reference works with page_text");
  const heading = await browser.find(tab, { role: "heading", name: "welcome" });
  assert.match(heading, /- heading "Welcome back" \[level=2\] \[ref=e2\]$/);
  const png = Buffer.from((await browser.screenshot(tab, { ref: refOf(heading) })).data, "base64");
  assert.ok(png.readUInt32BE(16) > 0);
  assert.equal(await browser.find(tab, { role: "main", name: "welcome" }), 'Nothing on the page has role main and a name containing "welcome". Take a snapshot to see what there is.', "a container's text is not its name");
  await browser.click(tab, { ref: close });
  assert.equal(await evaluate("document.title"), "closed", "the snapshot's reference still works");
});

test("clicks and screenshots of an element in a frame allow for the frame's border, padding and scale", { skip }, async () => {
  const frame = `<body style="margin:0"><button style="margin-left:100px;width:40px;height:20px;border:0;padding:0" onclick="parent.document.title='frame clicked'">Go</button>`;
  await open(`<iframe srcdoc="${frame.replaceAll('"', "&quot;")}" style="border:10px solid black;padding:6px;width:400px;height:200px;transform:scale(0.5);transform-origin:0 0"></iframe>`, { head: "<style>body{margin:0}</style>" });
  const go = refOf(await browser.find(tab, { role: "button", name: "go" }));
  await browser.click(tab, { ref: go });
  assert.equal(await evaluate("document.title"), "frame clicked");
  const png = Buffer.from((await browser.screenshot(tab, { ref: go })).data, "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [20, 10]);
});

test("page_text reads the page one block per line, leaves hidden text out and keeps the references", { skip }, async () => {
  await open(`<h1>Order 1042</h1><p>Paid on <b>14 December</b>.</p><p style="display:none">secret</p>
    <section id="items"><p>2 × Mug</p><p>1 × Tea</p></section><button onclick="document.title='clicked'">Go</button>`);
  const go = refOf(await browser.find(tab, { role: "button", name: "go" }));
  assert.equal(await browser.pageText(tab, {}), "Order 1042\nPaid on 14 December.\n2 × Mug\n1 × Tea\nGo");
  await browser.click(tab, { ref: go });
  assert.equal(await evaluate("document.title"), "clicked", "the reference still works after page_text");
});

test("page_text of one element, and of a page with no text", { skip }, async () => {
  await open(`<div role="dialog"><button>Close</button><p>Inside the dialog</p></div><p>Outside</p>`);
  const dialogButton = refOf(await browser.find(tab, { role: "button", name: "close" }));
  assert.equal(await browser.pageText(tab, { ref: dialogButton }), "Close");
  await assert.rejects(browser.pageText(tab, { ref: "e999" }), /Element e999 is not on the page any more/);
  await open("");
  assert.equal(await browser.pageText(tab, {}), "The page shows no text.");
});

test("a screenshot of one element is that element's size, even below the fold", { skip }, async () => {
  await open(`<div style="height:2000px"></div><div id="box" role="button" style="width:120px;height:80px;background:red">Box</div>`);
  const box = refOf(await browser.find(tab, { name: "box" }));
  const { data, mimeType } = await browser.screenshot(tab, { ref: box });
  assert.equal(mimeType, "image/png");
  const png = Buffer.from(data, "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [120, 80]);
});

test("viewport lays the page out at another size until it is reset", { skip }, async () => {
  await open("<p>Hello</p>");
  const ownWidth = await evaluate("innerWidth");
  assert.match(await browser.setViewport(tab, { width: 700, height: 500 }), /lays out pages at 700×500 now/);
  assert.deepEqual(await evaluate("[innerWidth, innerHeight]"), [700, 500]);
  // A phone follows the page's viewport meta tag, and lays out a page without one at 980 pixels.
  assert.match(await browser.setViewport(tab, { width: 390, height: 844, mobile: true }), /lays out pages at 390×844 as a phone now/);
  await open("<p>Phone</p>", { pathname: "/phone", head: '<meta name="viewport" content="width=device-width">' });
  assert.equal(await evaluate("innerWidth"), 390, "it lasts across navigations");
  assert.match(await browser.setViewport(tab, {}), /at its window's size again/);
  assert.equal(await evaluate("innerWidth"), ownWidth);
});

test("drag finishes an HTML drag and drop", { skip }, async () => {
  await open(`<div id="card" role="button" draggable="true" style="width:100px;height:40px" ondragstart="event.dataTransfer.setData('text/plain','card-7')">Card</div>
    <div id="lane" role="button" style="margin-top:100px;width:200px;height:100px;background:#eee"
      ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.title = 'dropped ' + event.dataTransfer.getData('text/plain')">Done lane</div>`);
  const card = refOf(await browser.find(tab, { name: "card" }));
  const lane = refOf(await browser.find(tab, { name: "done lane" }));
  assert.match(await browser.drag(tab, { from: card, to: lane }), /Dragged e\d+ to e\d+\./);
  assert.equal(await evaluate("document.title"), "dropped card-7");
});

test("drag moves the pointer for a page that follows it, and lets go at the target", { skip }, async () => {
  await open(`<div id="handle" role="button" style="position:absolute;left:20px;top:20px;width:40px;height:40px;background:blue">Handle</div>
    <div id="target" role="button" style="position:absolute;left:300px;top:200px;width:60px;height:60px">Target</div>
    <script>
      let moves = 0, down = false;
      handle.addEventListener("pointerdown", () => { down = true; });
      addEventListener("pointermove", (event) => { if (down && event.buttons === 1) moves++; });
      addEventListener("pointerup", (event) => { if (down) document.title = "up at " + document.elementFromPoint(event.clientX, event.clientY).id + " after " + (moves > 2 ? "moves" : "no moves"); down = false; });
    </script>`);
  const handle = refOf(await browser.find(tab, { name: "handle" }));
  const target = refOf(await browser.find(tab, { name: "target" }));
  await browser.drag(tab, { from: handle, to: target });
  assert.equal(await evaluate("document.title"), "up at target after moves");
});

test("upload_file fills a hidden file input through its label, and the page sees the change", { skip }, async () => {
  const folder = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-upload-"));
  const file = path.join(folder, "invoice.pdf");
  fs.writeFileSync(file, "%PDF-1.4 test");
  try {
    await open(`<label id="pick" role="button" for="file">Choose invoice</label><input id="file" type="file" hidden
      onchange="document.title = this.files[0].name + ' ' + this.files[0].size">`);
    const pick = refOf(await browser.find(tab, { name: "choose invoice" }));
    assert.match(await browser.uploadFile(tab, { ref: pick, paths: [file] }), /Chose invoice\.pdf in the file input of e\d+\./);
    assert.equal(await evaluate("document.title"), "invoice.pdf 13");

    await open(`<input type="file" onchange="document.title = 'one input: ' + this.files[0].name">`);
    await browser.uploadFile(tab, { paths: [file] });
    assert.equal(await evaluate("document.title"), "one input: invoice.pdf", "the page's only file input needs no ref");

    // Bigger than one part, with its type, and an empty file next to it.
    const big = path.join(folder, "scan.png");
    const bytes = Buffer.alloc(1_000_003, 0);
    for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 31) % 251;
    fs.writeFileSync(big, bytes);
    const empty = path.join(folder, "notes.txt");
    fs.writeFileSync(empty, "");
    const expectedSum = bytes.reduce((sum, byte) => (sum + byte) % 65_536, 0);
    await open(`<input type="file" multiple onchange="Promise.all([...this.files].map(async (f) => f.name + ':' + f.type + ':' + f.size + ':' + new Uint8Array(await f.arrayBuffer()).reduce((s, b) => (s + b) % 65536, 0))).then((parts) => document.title = parts.join(' '))">`);
    await browser.uploadFile(tab, { paths: [big, empty] });
    // The page reads the files asynchronously.
    const read = await evaluate("new Promise((done) => { const check = () => (document.title.includes('scan.png') ? done(document.title) : setTimeout(check, 20)); check(); })");
    assert.equal(read, `scan.png:image/png:1000003:${expectedSum} notes.txt:text/plain:0:0`);

    await assert.rejects(browser.uploadFile(tab, { paths: ["invoice.pdf"] }), /invoice\.pdf is not an absolute path/);
    await assert.rejects(browser.uploadFile(tab, { paths: [path.join(folder, "missing.pdf")] }), /There is no file at/);
    await open(`<input type="file" id="a"><input type="file" id="b">`);
    await assert.rejects(browser.uploadFile(tab, { paths: [file] }), /The page has 2 file inputs\. Pass the ref/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("downloads reports what a page in the tab downloaded", { skip }, async () => {
  const folder = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-downloads-"));
  try {
    // Into a folder of the test's own, never the user's Downloads.
    await chrome.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: folder });
    chrome.pages.set("/report.txt", { body: "x".repeat(2_000_000), headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="report.txt"' } });
    assert.equal(await browser.downloads(tab, {}), "Pages in this tab have started no downloads while you controlled it.");
    await open(`<a href="/report.txt">Get the report</a>`);
    await browser.click(tab, { ref: refOf(await browser.find(tab, { name: "get the report" })) });
    const listed = await browser.downloads(tab, { seconds: 10 });
    assert.match(listed, /^- report\.txt: finished, 2\.0 MB, (saved as .+|in the folder Chrome saves downloads to)\. From http:\/\/127\.0\.0\.1:\d+\/report\.txt$/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("recording saves the actions as an animated PNG that a browser can play", { skip }, async () => {
  await open(`<button onclick="document.body.style.background='#cfc'; this.textContent='Done'">Start</button>`);
  assert.match(await browser.recording(tab, { action: "start" }), /Recording tab \d+\./);
  await browser.click(tab, { ref: refOf(await browser.find(tab, { name: "start" })) });
  await browser.scroll(tab, { pages: 1 });
  const saved = await browser.recording(tab, { action: "stop" });
  const file = saved.match(/at (\S+\.png)\./)[1];
  try {
    assert.match(saved, /^Saved 4 frames as an animated PNG at /);
    assert.match(path.basename(path.dirname(file)), /^agent-computer-use-.{6}$/, "in a folder of its own, with a random name");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600, "for this user only");
    const png = fs.readFileSync(file);
    const chunks = [];
    for (let offset = 8; offset < png.length; offset += 12 + png.readUInt32BE(offset)) {
      chunks.push({ type: png.toString("ascii", offset + 4, offset + 8), data: png.subarray(offset + 8, offset + 8 + png.readUInt32BE(offset)) });
    }
    assert.equal(chunks.filter(({ type }) => type === "fcTL").length, 4);
    assert.equal(chunks.find(({ type }) => type === "acTL").data.readUInt32BE(0), 4, "acTL says four frames");
    // The browser that took the screenshots plays the file back.
    await open(`<img id="replay" src="data:image/png;base64,${png.toString("base64")}">`, { pathname: "/replay" });
    assert.deepEqual(await evaluate("replay.decode().then(() => [replay.naturalWidth > 0, replay.naturalHeight > 0])"), [true, true]);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
  await assert.rejects(browser.recording(tab, { action: "stop" }), /is not being recorded/);
});
