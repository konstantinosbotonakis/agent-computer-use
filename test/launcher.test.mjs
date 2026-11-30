import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launcherScript, shellQuote } from "../src/paths.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const PROJECT = fileURLToPath(new URL("..", import.meta.url));
// These run the launcher with sh, which Windows does not have. Its launcher is checked below, and
// by the install test that runs on Windows.
const unixOnly = { skip: process.platform === "win32" };

test("shellQuote gives sh exactly the text it was given", unixOnly, () => {
  for (const text of ["plain", "with space", "it's", "''", "$(touch /tmp/acu-pwned)", "`id`", 'say "hi"', "back\\slash", "line\nbreak", "a;b&&c|d", "$HOME", "*", "~", "-n", "ünï cödé"]) {
    const echoed = execFileSync("sh", ["-c", `printf %s ${shellQuote(text)}`], { encoding: "utf8" });
    assert.equal(echoed, text, JSON.stringify(text));
  }
  assert.equal(fs.existsSync("/tmp/acu-pwned"), false);
});

// The folder name has a quote, a space and a dollar sign in it, which a launcher with the path in
// double quotes would get wrong.
function installInto(home) {
  const cli = path.join(PROJECT, "bin", "agent-computer-use.mjs");
  const chrome = path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome");
  fs.mkdirSync(chrome, { recursive: true });
  const stateDir = path.join(home, ".agent-computer-use");
  const env = { ...process.env, HOME: home, AGENT_COMPUTER_USE_HOME: stateDir };
  return { stdout: execFileSync(process.execPath, [cli, "install"], { env, encoding: "utf8" }), stateDir, env };
}

test("the host launcher works when the install folder has quotes, spaces and dollar signs in its name", unixOnly, (t) => {
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "o'brien's $HOME (copy)");
  fs.mkdirSync(home);
  const { stateDir, env } = installInto(home);

  const launcher = fs.readFileSync(path.join(stateDir, "native-host.sh"), "utf8");
  assert.match(launcher, /^exec '/m);
  // Chrome closes the host's input when the extension goes away, which ends the host cleanly.
  const run = spawnSync("sh", [path.join(stateDir, "native-host.sh")], { env, input: "", timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr?.toString());
  assert.deepEqual(fs.readdirSync(path.join(stateDir, "hosts")), [], "the host started, and removed its socket as it stopped");
});

test("the launcher passes on the folder that install was told to use, because Chrome gives the host no environment", unixOnly, async (t) => {
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "o'brien home");
  fs.mkdirSync(home);
  const { stateDir } = installInto(home);
  const launcher = fs.readFileSync(path.join(stateDir, "native-host.sh"), "utf8");
  assert.match(launcher, /^export AGENT_COMPUTER_USE_HOME='.*o'\\''brien home.*'$/m);

  // Started the way Chrome starts it: with a bare environment that says nothing about the folder.
  const { AGENT_COMPUTER_USE_HOME, ...bare } = process.env;
  assert.ok(AGENT_COMPUTER_USE_HOME === undefined || AGENT_COMPUTER_USE_HOME !== stateDir);
  const host = spawn("sh", [path.join(stateDir, "native-host.sh")], { env: { ...bare, HOME: path.join(root, "elsewhere") } });
  t.after(() => host.kill());
  const socket = path.join(stateDir, "hosts", `${host.pid}.sock`);
  for (let attempt = 0; attempt < 100 && !fs.existsSync(socket); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(socket), true, "the host made its socket in the install's folder");
  assert.equal(fs.existsSync(path.join(root, "elsewhere")), false, "and not in the default one");
});

test("without AGENT_COMPUTER_USE_HOME the launcher sets nothing", unixOnly, (t) => {
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome"), { recursive: true });
  const { AGENT_COMPUTER_USE_HOME, ...bare } = process.env;
  execFileSync(process.execPath, [path.join(PROJECT, "bin", "agent-computer-use.mjs"), "install"], { env: { ...bare, HOME: home } });
  const launcher = fs.readFileSync(path.join(home, ".agent-computer-use", "native-host.sh"), "utf8");
  assert.doesNotMatch(launcher, /AGENT_COMPUTER_USE_HOME/);
});

test("the launcher is a shell script, or on Windows a batch file, and each passes on the folder install was told to use", () => {
  const sh = { nodePath: "/usr/local/bin/node", hostScript: "/home/me/.agent-computer-use/host/native-host.mjs", platform: "linux" };
  assert.equal(launcherScript(sh), "#!/bin/sh\nexec '/usr/local/bin/node' '/home/me/.agent-computer-use/host/native-host.mjs'\n");
  assert.equal(launcherScript({ ...sh, home: "/srv/o'brien" }), "#!/bin/sh\nexport AGENT_COMPUTER_USE_HOME='/srv/o'\\''brien'\nexec '/usr/local/bin/node' '/home/me/.agent-computer-use/host/native-host.mjs'\n");

  const cmd = { nodePath: String.raw`C:\Program Files\nodejs\node.exe`, hostScript: String.raw`C:\Users\me\.agent-computer-use\host\native-host.mjs`, platform: "win32" };
  assert.equal(launcherScript(cmd), `@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.agent-computer-use\\host\\native-host.mjs" %*\r\n`);
  // cmd reads a percent sign as the start of a variable, and the quotes around the assignment keep & and ^ from meaning anything.
  assert.equal(
    launcherScript({ ...cmd, home: String.raw`D:\100% & more\state` }),
    `@echo off\r\nset "AGENT_COMPUTER_USE_HOME=D:\\100%% & more\\state"\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.agent-computer-use\\host\\native-host.mjs" %*\r\n`,
  );
});
