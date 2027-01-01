import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { desktopEnvironment, linuxDesktopEnabled, registerLinuxDesktop } from "../src/linux-desktop.mjs";
import { sessionName, serverUnit } from "../src/linux-server.mjs";
import { createFakeBroker } from "./fake-broker.mjs";

test("a server session never falls back to another profile on invalid input", () => {
  assert.equal(sessionName("install", []), null);
  assert.equal(sessionName("mcp", ["--server"]), "default");
  assert.equal(sessionName("browser", ["status"]), "default");
  assert.equal(sessionName("doctor", ["--session", "worker-2"]), "worker-2");
  for (const value of ["", "../default", "x%h", "x\ny", "--server", "a".repeat(33)]) {
    assert.throws(() => sessionName("mcp", ["--session", value]));
  }
  assert.throws(() => sessionName("uninstall", ["--session=worker"]));
  assert.throws(() => sessionName("browser", ["stop", "--server=worker"]));
  assert.throws(() => sessionName("mcp", ["--session"]));
  assert.throws(() => sessionName("mcp", ["--session", "a", "--session", "b"]));
});

test("supervised desktops use distinct private runtime directories and recover on exit", () => {
  const unit = serverUnit("worker-2", "/usr/bin/chromium");
  assert.match(unit, /Restart=always/);
  assert.match(unit, /RuntimeDirectory=acu-worker-2\n/);
  assert.match(unit, /RuntimeDirectoryMode=0700/);
  assert.ok(unit.includes("Environment=XDG_RUNTIME_DIR=%t/acu-worker-2"));
  assert.match(unit, /UMask=0077/);
  assert.doesNotMatch(unit, /--no-sandbox|remote-debugging/);
});

test("Linux desktop control is opt-in outside managed sessions", () => {
  assert.equal(linuxDesktopEnabled(null, {}), false);
  assert.equal(linuxDesktopEnabled(null, { AGENT_COMPUTER_USE_DESKTOP: "1" }), true);
  assert.equal(linuxDesktopEnabled({}, {}), true);
  assert.equal(linuxDesktopEnabled({}, { AGENT_COMPUTER_USE_DESKTOP: "0" }), false);
});

test("a second managed capture releases a stalled frame without changing tab focus", { timeout: 3000 }, async () => {
  let release;
  const broker = createFakeBroker({ cdp: {
    "Page.captureScreenshot": () => {
      if (!release) return new Promise((resolve) => { release = resolve; });
      release({ data: "png" });
      return { data: "png" };
    },
  } });
  const browser = new Browser(broker, { virtualDisplay: true });
  await browser.claimTab(1);
  assert.equal((await browser.screenshot(1, {})).data, "png");
  assert.equal(broker.commands("Page.captureScreenshot").length, 2);
});

test("capture errors are returned directly without repeating the request", async () => {
  const broker = createFakeBroker({ cdp: { "Page.captureScreenshot": () => { throw new Error("tab closed"); } } });
  const browser = new Browser(broker, { virtualDisplay: true });
  await browser.claimTab(1);
  await assert.rejects(browser.screenshot(1, {}), /tab closed/);
  assert.equal(broker.commands("Page.captureScreenshot").length, 1);
});

test("a managed capture never asks for a second frame after leaving an allowed site", { timeout: 3000 }, async () => {
  const broker = createFakeBroker({ cdp: {
    "Page.getFrameTree": { frameTree: { frame: { id: "main", url: "https://allowed.test/" } } },
    "Page.captureScreenshot": () => {
      broker.cdpEvent(1, "Page.frameNavigated", { frame: { id: "main", url: "https://other.test/" } });
      return new Promise(() => {});
    },
  } });
  const browser = new Browser(broker, { sites: ["allowed.test"], virtualDisplay: true });
  await browser.claimTab(1);
  await assert.rejects(browser.screenshot(1, {}), /other\.test/);
  assert.equal(broker.commands("Page.captureScreenshot").length, 1);
});

test("X11 helpers inherit desktop settings without credentials or executable overrides", () => {
  const settings = { HOME: "/home/user", DISPLAY: ":7", XAUTHORITY: "/run/user/1000/Xauthority",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", LANG: "el_GR.UTF-8", LC_CTYPE: "C.UTF-8",
    XDG_RUNTIME_DIR: "/run/user/1000", XDG_CONFIG_HOME: "/home/user/.config" };
  assert.deepEqual(desktopEnvironment({
    ...settings, PATH: "/custom", SSH_AUTH_SOCK: "private", PROVIDER_TOKEN: "private",
    LD_PRELOAD: "/custom/library", LC_FAKE_KEY: "private", XDG_FAKE_KEY: "private",
  }), { ...settings, PATH: "/usr/local/bin:/usr/bin:/bin" });
});

test("the Linux reference lists every registered desktop tool exactly once", () => {
  const names = [];
  registerLinuxDesktop((name) => names.push(name));
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.split("## Linux desktops")[1].split("### Managed Linux server")[0];
  const documented = [...section.matchAll(/^\| `(desktop_\w+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual(documented.sort(), names.sort());
});
