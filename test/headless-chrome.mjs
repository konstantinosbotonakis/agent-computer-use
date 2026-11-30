import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { TEMP_ROOT } from "./temp-root.mjs";

// Tests that need a real page run in a headless Chromium-based browser of their own, with an
// empty profile in a temporary folder. It is never the user's running browser. Set CHROME_PATH
// to choose one. Tests skip when none is found.
export function findChrome() {
  return [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ].find((candidate) => candidate && fs.existsSync(candidate));
}

// A browser, a small web server for pages the tests write, and a stand-in for BrokerClient that
// sends Browser's DevTools commands straight to the browser, over a pipe.
export class ChromeFixture {
  #child;
  #profile;
  #nextId = 1;
  #pending = new Map();
  #listeners = [];
  #tabs = new Map(); // tab id -> DevTools session id
  #attached = new Set();
  #server;
  pages = new Map(); // path -> { body, headers, delay } or a function (request, response)
  broker;

  static async start() {
    const fixture = new ChromeFixture();
    await fixture.#launch();
    return fixture;
  }

  async #launch() {
    this.#profile = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-chrome-"));
    const flags = ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${this.#profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio"];
    if (process.getuid?.() === 0) flags.push("--no-sandbox");
    this.#child = spawn(findChrome(), [...flags, "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    let buffered = "";
    this.#child.stdio[4].setEncoding("utf8");
    this.#child.stdio[4].on("data", (chunk) => {
      buffered += chunk;
      let end = buffered.indexOf("\0");
      while (end >= 0) {
        this.#handle(JSON.parse(buffered.slice(0, end)));
        buffered = buffered.slice(end + 1);
        end = buffered.indexOf("\0");
      }
    });
    this.#child.stdio[3].on("error", () => {});
    this.#server = http.createServer((request, response) => this.#serve(request, response));
    await new Promise((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.broker = this.#makeBroker();
    process.on("exit", () => this.#child.kill("SIGKILL"));
    await this.send("Browser.getVersion");
  }

  #handle(message) {
    if (message.id) {
      const { resolve, reject } = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else {
      for (const listener of this.#listeners) listener(message.sessionId, message.method, message.params);
    }
  }

  #serve(request, response) {
    const page = this.pages.get(new URL(request.url, "http://x").pathname);
    if (typeof page === "function") return page(request, response);
    if (!page) {
      response.writeHead(404).end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html", ...page.headers });
    setTimeout(() => response.end(page.body), page.delay ?? 0);
  }

  get origin() {
    return `http://127.0.0.1:${this.#server.address().port}`;
  }

  send(method, params = {}, sessionId) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }

  // Sends a DevTools command to one of the tabs, for example to change its device pixel ratio.
  sendToTab(tabId, method, params) {
    return this.send(method, params, this.#tabs.get(tabId));
  }

  // Opens a blank tab and returns its id, which stands in for a Chrome tab id.
  async newTab() {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const tabId = this.#tabs.size + 1;
    this.#tabs.set(tabId, sessionId);
    return tabId;
  }

  // Serves body at path, after delay milliseconds, and returns its address.
  page(pathname, body, { delay = 0, headers = {} } = {}) {
    this.pages.set(pathname, { body, delay, headers });
    return this.origin + pathname;
  }

  #makeBroker() {
    const listeners = [];
    this.#listeners.push((sessionId, method, params) => {
      const tabId = [...this.#tabs].find(([, session]) => session === sessionId)?.[0];
      if (tabId) for (const listener of listeners) listener({ event: "cdp.event", params: { tabId, method, params } });
    });
    return {
      onEvent: (listener) => listeners.push(listener),
      request: async (op, params = {}) => {
        if (op === "tabs.attach") {
          const fresh = !this.#attached.has(params.tabId);
          this.#attached.add(params.tabId);
          return { fresh };
        }
        if (op === "cdp.send") return this.send(params.method, params.params, this.#tabs.get(params.tabId));
        if (op === "tabs.claim") return { tabId: params.tabId };
        return {};
      },
    };
  }

  async close() {
    const exited = new Promise((resolve) => this.#child.once("exit", resolve));
    this.#child.kill("SIGKILL");
    await exited;
    this.#server.close();
    this.#server.closeAllConnections?.();
    // The browser's helper processes can write for a moment after the main one is gone.
    try {
      fs.rmSync(this.#profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // A leftover temporary folder is not a test failure.
    }
  }
}
