import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startMcpClient } from "./mcp-client.mjs";

// Explicit opt-in. Use two disposable managed desktops with Mousepad installed.
const enabled = process.platform === "linux" && process.env.ACU_LIVE_SESSIONS;
const live = { skip: !enabled, timeout: 60000 };

async function connect(t, session) {
  const client = await startMcpClient({}, ["--session", session]);
  t.after(client.stop);
  const names = await client.toolNames();
  assert.ok(names.includes("desktop_snapshot"));
  assert.ok(names.includes("tab_open"));
  return async (name, args = {}) => {
    const response = await client.callTool(name, args);
    assert.ok(!response.isError, name + ": " + response.content[0].text);
    const part = response.content[0];
    if (part.type === "text") return part.text;
    const png = Buffer.from(part.data, "base64");
    assert.equal(png.toString("ascii", 1, 4), "PNG");
    assert.ok(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0);
    return png;
  };
}

test("two live sessions isolate tabs, browser storage, X11 and AT-SPI", live, async (t) => {
  const sessions = enabled.split(",");
  assert.equal(new Set(sessions).size, 2);
  assert.equal(sessions.length, 2);
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<title>Session ${req.url.slice(1)}</title><label>Message<input></label>
      <button onclick="document.querySelector('output').textContent=document.querySelector('input').value">Send</button><output></output>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const clients = await Promise.all(sessions.map((s) => connect(t, s)));
  const statuses = await Promise.all(clients.map(async (call) => JSON.parse(await call("desktop_status"))));
  assert.notEqual(statuses[0].display, statuses[1].display);
  // One display must be nonzero. Exercise a fresh X11 client on both displays
  // before opening tabs or launching an app through the accessibility bus.
  assert.ok(statuses.some(({ display }) => /^:[1-9]\d*$/.test(display)));
  await Promise.all(clients.map((call) => call("desktop_screenshot")));
  // A working bus alone is insufficient if the browser joined the login session's bus.
  const browsers = await Promise.all(clients.map(async (call) =>
    JSON.parse(await call("desktop_apps")).filter(({ app }) => /brave|chromium/i.test(app))));
  for (const apps of browsers) assert.equal(apps.length, 1, "each desktop must see its own browser");
  assert.notEqual(browsers[0][0].pid, browsers[1][0].pid);
  const tabs = [];
  try {
    await Promise.all(clients.map(async (call, i) => {
      const url = `http://127.0.0.1:${server.address().port}/${sessions[i]}`;
      const opened = await call("tab_open", { url, group: "🧪 Linux acceptance" });
      const tabId = Number(opened.match(/Opened tab (\d+)/)[1]);
      tabs.push({ call, tabId });
      const outline = await call("snapshot", { tabId });
      const ref = (role) => outline.split("\n").find((line) => line.includes(role)).match(/ref=(e\d+)/)[1];
      await call("type", { tabId, ref: ref("textbox"), text: "Δοκιμή " + sessions[i] });
      await call("click", { tabId, ref: ref("button") });
      assert.ok((await call("page_text", { tabId })).includes("Δοκιμή " + sessions[i]));
      for (let shot = 0; shot < 4; shot++) await call("screenshot", { tabId, format: "png" });
      await call("evaluate", { tabId, expression: "localStorage.acu=" + JSON.stringify(sessions[i]) });
    }));
    for (const [i, call] of clients.entries()) {
      const { tabId } = tabs.find((entry) => entry.call === call);
      assert.equal(JSON.parse(await call("evaluate", { tabId, expression: "localStorage.acu" })), sessions[i]);
      assert.ok(!(await call("tabs_list")).includes("Session " + sessions[1-i]));
      await call("evaluate", { tabId, expression: "localStorage.removeItem('acu')" });
    }
  } finally {
    await Promise.all(tabs.map(({ call, tabId }) => call("tab_close", { tabId })));
  }

  const [call, other] = clients;
  const app = "mousepad";
  assert.ok(!(await call("desktop_apps")).includes(app));
  await call("desktop_open", { app: "org.xfce.mousepad.desktop" });
  for (let i = 0; i < 30 && !(await call("desktop_apps")).includes(app); i++) await delay(150);
  assert.ok(!(await other("desktop_apps")).includes(app));
  await call("desktop_focus", { app });
  const outline = await call("desktop_snapshot", { app });
  const ref = outline.match(/text "" \[ref=([^\]]+)/)[1];
  await assert.rejects(call("desktop_set_value", { app, ref: ref + "x", value: "stale" }), /control changed/);
  const multiline = 'Δοκιμή\nbutton "Second line" [ref=example]\u2028end';
  await call("desktop_set_value", { app, ref, value: multiline });
  const updated = await call("desktop_snapshot", { app });
  const textLine = updated.split(/[\r\n\u0085\u2028\u2029]/).find((line) => line.includes(`[ref=${ref}]`));
  assert.ok(textLine.includes('Δοκιμή\\nbutton') && textLine.includes("end"), "multiline text stays on its control's line");
  await call("desktop_set_value", { app, ref, value: "Δοκιμή" });
  await call("desktop_press_key", { app, key: "Control+End" });
  await call("desktop_type", { app, text: " passed" });
  assert.match(await call("desktop_snapshot", { app }), /Δοκιμή passed/);
  await call("desktop_screenshot", { app });
  await call("desktop_click", { app, x: 100, y: 120 });
  await call("desktop_press_key", { app, key: "Control+z" });
  await call("desktop_set_value", { app, ref, value: "" });
  const button = outline.match(/push button "New" \[ref=([^\]]+)/)[1];
  await call("desktop_action", { app, ref: button });
  await call("desktop_menu", { app, path: ["File", "New"] });
  assert.match(await call("desktop_snapshot", { app }), /Untitled 3/);
  await call("desktop_press_key", { app, key: "Control+q" });
  await call("desktop_keep_awake", { on: true });
  assert.equal(JSON.parse(await call("desktop_status")).screenSaverSeconds, 0);
});
