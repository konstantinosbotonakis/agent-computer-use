import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { STATE_DIR } from "./paths.mjs";

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const HELPER_SOURCE = fileURLToPath(new URL("./desktop-helper.swift", import.meta.url));
export const KEEP_AWAKE_LABEL = "com.agentcomputeruse.keepawake";
// Only reverse-DNS names such as com.apple.TextEdit are tried as bundle ids. A name with one dot,
// such as Node.js, is an app name.
const BUNDLE_ID = /^[\w-]+(\.[\w-]+){2,}$/;

let compiling = null;

// The helper is compiled once per source version. Processes the agent starts inherit the agent
// app's Accessibility and Screen Recording permissions, so the binary needs no grant of its own.
export async function ensureHelper() {
  const source = fs.readFileSync(HELPER_SOURCE);
  const hash = crypto.createHash("sha256").update(source).digest("hex").slice(0, 12);
  const helper = path.join(STATE_DIR, "desktop", `desktop-helper-${hash}`);
  if (fs.existsSync(helper)) return helper;
  // Calls that arrive while the first one compiles wait for it instead of compiling again.
  compiling ??= compileHelper(helper).finally(() => {
    compiling = null;
  });
  await compiling;
  return helper;
}

async function compileHelper(helper) {
  const directory = path.dirname(helper);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Other agent processes can compile at the same time, so this one builds in a folder of its own
  // and renames the result into place, which replaces the file in one step.
  const buildDirectory = fs.mkdtempSync(path.join(directory, ".build-"));
  try {
    const built = path.join(buildDirectory, "desktop-helper");
    try {
      await run("swiftc", ["-O", "-swift-version", "5", HELPER_SOURCE, "-o", built], { timeout: 180_000 });
    } catch (error) {
      throw new Error(`Could not compile the desktop helper. Install the Xcode Command Line Tools with xcode-select --install. ${error.stderr || error.message}`);
    }
    fs.renameSync(built, helper);
  } finally {
    fs.rmSync(buildDirectory, { recursive: true, force: true });
  }
}

// The arguments go to the helper on stdin, not on its command line, so text an agent types or a
// value it sets never shows up in `ps`, and cannot come back in an error that quotes the command.
async function helper(command, args = {}, timeoutMs = 60_000) {
  const running = run(await ensureHelper(), [command], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  running.child.stdin.on("error", () => {});
  running.child.stdin.end(JSON.stringify(args));
  let stdout;
  try {
    ({ stdout } = await running);
  } catch (error) {
    if (error.killed) throw new Error(`The desktop helper did not finish within ${timeoutMs / 1000} seconds.`);
    throw new Error(`The desktop helper failed${error.stderr ? `: ${error.stderr.trim().slice(0, 500)}` : ""}.`);
  }
  const message = JSON.parse(stdout);
  if (message.error) throw new Error(message.error);
  return message.result;
}

// Typing runs at a few milliseconds a character, so the time allowed grows with the text.
export function typeTimeoutMs(text) {
  return 60_000 + text.length * 20;
}

async function keepAwakeIsOn() {
  try {
    await run("launchctl", ["list", KEEP_AWAKE_LABEL]);
    return true;
  } catch {
    return false;
  }
}

// launchctl remove returns before the job is gone, and submitting the same label too early fails.
async function waitUntilKeepAwakeIsOff() {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!(await keepAwakeIsOn())) return;
    await sleep(100);
  }
  throw new Error(`launchd still lists the keep-awake job after 5 seconds. Try again, or run: launchctl remove ${KEEP_AWAKE_LABEL}`);
}

// Used by uninstall, so the Mac does not stay awake with nothing left to turn it off.
export async function stopKeepAwake() {
  await run("launchctl", ["remove", KEEP_AWAKE_LABEL]).catch(() => {});
}

// Values go to the open command, which would read a leading dash as one of its own options.
function refuseDash(what, value) {
  if (value?.startsWith("-")) throw new Error(`${what} cannot start with "-": ${value}`);
}

// The ways open can name an app. A process id becomes the app's path, and a reverse-DNS name is
// tried as a bundle id first, then as a name.
async function appChoices(app) {
  refuseDash("The app", app);
  if (/^\d+$/.test(app)) return [["-a", (await helper("find_app", { app })).path]];
  return BUNDLE_ID.test(app) ? [["-b", app], ["-a", app]] : [["-a", app]];
}

async function runOpen(flags, app, tail = []) {
  let failure;
  for (const choice of app ? await appChoices(app) : [[]]) {
    try {
      await run("open", [...flags, ...choice, ...tail]);
      return;
    } catch (error) {
      failure = error;
    }
  }
  throw new Error(failure.stderr?.trim() || failure.message);
}

export class Desktop {
  async status() {
    const status = await helper("status");
    return JSON.stringify({ ...status, keepAwake: await keepAwakeIsOn() }, null, 2);
  }

  async apps() {
    return JSON.stringify(await helper("apps"), null, 2);
  }

  // -g opens in the background, so the user's front app keeps focus. -- ends the options, so a
  // file or address is never read as one.
  async open({ app, url }) {
    refuseDash("The url or file path", url);
    await runOpen(["-g"], app, url ? ["--", url] : []);
    return `Opened ${[app, url].filter(Boolean).join(" with ")}.`;
  }

  // Brings the app to the front, which commands on the current selection need.
  async focus({ app }) {
    await runOpen([], app);
    return helper("wait_front", { app });
  }

  snapshot({ app, menus }) {
    return helper("snapshot", { app, menus });
  }

  action({ app, ref, action }) {
    return helper("action", { app, ref, action });
  }

  setValue({ app, ref, value }) {
    return helper("set_value", { app, ref, value });
  }

  menu({ app, path: menuPath }) {
    return helper("menu", { app, path: menuPath });
  }

  pressKey({ app, key }) {
    return helper("press_key", { app, key });
  }

  type({ app, text }) {
    return helper("type", { app, text }, typeTimeoutMs(text));
  }

  async screenshot({ app }) {
    const { screenLocked, screenRecording } = await helper("status");
    if (screenLocked) throw new Error("The screen is locked, so macOS only returns the lock screen. Use desktop_snapshot to read the app instead.");
    if (!screenRecording) {
      throw new Error("macOS has not given Screen Recording access to the app that runs your agent. Allow it in System Settings > Privacy & Security > Screen Recording, then restart the agent.");
    }
    const args = ["-x", "-o", "-t", "png"];
    if (app) {
      const [front] = await helper("windows", { app });
      if (!front) throw new Error(`${app} has no window on screen.`);
      args.push("-l", String(front.id));
    }
    const file = path.join(os.tmpdir(), `agent-computer-use-${process.pid}-${Date.now()}.png`);
    try {
      await run("screencapture", [...args, file]);
      return { data: fs.readFileSync(file).toString("base64"), mimeType: "image/png" };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  // A launchd job outlives the agent and its shell, so the Mac stays awake and unlocked until it is turned off.
  async keepAwake({ on }) {
    if (await keepAwakeIsOn()) {
      await run("launchctl", ["remove", KEEP_AWAKE_LABEL]);
      await waitUntilKeepAwakeIsOff();
    }
    if (!on) return "Keep-awake is off. The display sleeps and locks on its normal schedule.";
    await run("launchctl", ["submit", "-l", KEEP_AWAKE_LABEL, "--", "/usr/bin/caffeinate", "-d", "-i", "-m", "-s"]);
    return "Keep-awake is on. The display, disks and system stay awake, so the screen does not lock on idle, until you turn it off or log out.";
  }
}
