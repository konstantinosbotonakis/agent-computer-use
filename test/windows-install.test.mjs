// install, uninstall and doctor on Windows write to the registry, so these tests make sure that no
// test reaches the real one. They run the CLI as if on Windows (test/fixtures/pretend-windows.mjs), so
// they run on every system, with the fake registry in a file (test/fixtures/fake-registry.mjs).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { registry } from "../src/windows-registry.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const PROJECT = fileURLToPath(new URL("..", import.meta.url));
const PRETEND_WINDOWS = new URL("./fixtures/pretend-windows.mjs", import.meta.url).href;
const FAKE_REGISTRY = new URL("./fixtures/fake-registry.mjs", import.meta.url).href;
const CHROME_KEY = "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.agentcomputeruse.host";

// A home folder with Chrome's user data folder in it, and the environment to run install in it.
function windowsHome(t, { localAppData = true } = {}) {
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-win-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const appData = path.join(home, "AppData", "Local");
  fs.mkdirSync(path.join(appData, "Google", "Chrome", "User Data"), { recursive: true });
  // Windows spells the names however it likes, so the one that has to be missing is matched without regard to case.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "LOCALAPPDATA"));
  const registryFile = path.join(root, "registry.json");
  const env = {
    ...inherited,
    ...(localAppData ? { LOCALAPPDATA: appData } : {}),
    HOME: home,
    USERPROFILE: home,
    AGENT_COMPUTER_USE_HOME: path.join(home, ".agent-computer-use"),
    ACU_TEST_REGISTRY: registryFile,
  };
  return { root, env, registryFile, keys: () => (fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, "utf8")) : {}) };
}

// A copy of the project to install from, as the tests of the build id and of the pinned settings make.
function projectCopy(root) {
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  for (const entry of ["bin", "src", "extension", "package.json"]) fs.cpSync(path.join(PROJECT, entry), path.join(project, entry), { recursive: true });
  return path.join(project, "bin", "agent-computer-use.mjs");
}

test("the real registry.run refuses while a test has ACU_TEST_REGISTRY set, and never starts reg.exe", async () => {
  const before = process.env.ACU_TEST_REGISTRY;
  process.env.ACU_TEST_REGISTRY = path.join(os.tmpdir(), "acu-never-written.json");
  try {
    await assert.rejects(registry.run(["add", "HKCU\\Software\\Nothing", "/ve", "/d", "x", "/f"]), /Refusing to run reg\.exe while ACU_TEST_REGISTRY is set/);
  } finally {
    if (before === undefined) delete process.env.ACU_TEST_REGISTRY;
    else process.env.ACU_TEST_REGISTRY = before;
  }
});

test("install from a copy of the project writes to the fake registry through the copy's own module, never to the real one", (t) => {
  const { root, env, keys } = windowsHome(t);
  const cli = projectCopy(root);

  const stdout = execFileSync(process.execPath, ["--import", PRETEND_WINDOWS, "--import", FAKE_REGISTRY, cli, "install"], { env, encoding: "utf8" });
  assert.match(stdout, /Registered the native host for Chrome/);
  assert.deepEqual(Object.keys(keys()), [CHROME_KEY], "the copy's registry calls went to the fake");

  // Without the fake, the copy's registry module is the real one, and it refuses before it can start reg.exe.
  const unguarded = spawnSync(process.execPath, ["--import", PRETEND_WINDOWS, cli, "install"], { env, encoding: "utf8" });
  assert.notEqual(unguarded.status, 0);
  assert.match(unguarded.stderr, /Refusing to run reg\.exe while ACU_TEST_REGISTRY is set/);
});

test("on Windows, install looks in AppData\\Local of the user's folder when LOCALAPPDATA is not set", (t) => {
  const { env, keys } = windowsHome(t, { localAppData: false });
  assert.equal(Object.keys(env).some((name) => name.toUpperCase() === "LOCALAPPDATA"), false);

  const stdout = execFileSync(process.execPath, ["--import", PRETEND_WINDOWS, "--import", FAKE_REGISTRY, path.join(PROJECT, "bin", "agent-computer-use.mjs"), "install"], { env, encoding: "utf8" });
  assert.match(stdout, /Registered the native host for Chrome/);
  assert.deepEqual(Object.keys(keys()), [CHROME_KEY]);
});
