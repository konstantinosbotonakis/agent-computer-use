import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { discoverHosts, hostTitle, pickHost, withIds } from "../src/hosts.mjs";
import { browserDataDirectories } from "../src/paths.mjs";
import { addProfileNames, findProfileDirectory, profileInfo } from "../src/profile-names.mjs";
import { tempState, unixSockets } from "./fake-hosts.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";

// Browsers' data folders, as Chrome lays them out: a Local State file with a name for each profile,
// and each profile's extension storage with the token in it. The storage is LevelDB, so the token
// sits in the middle of other bytes.
function fakeBrowsers(t) {
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-browsers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (browser, profiles) => {
    const userDataDir = path.join(root, browser);
    const infoCache = {};
    for (const [profileDir, { name, userName = "", token, file = "000003.log" }] of Object.entries(profiles)) {
      infoCache[profileDir] = { name, user_name: userName };
      if (token) {
        const folder = path.join(userDataDir, profileDir, "Local Extension Settings", EXTENSION_ID);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, file), Buffer.concat([Buffer.from([0, 1, 2, 255, 254]), Buffer.from(`\u0001profileToken\u0001"${token}"`), Buffer.from([7, 7, 7])]));
      }
    }
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(userDataDir, "Local State"), JSON.stringify({ profile: { info_cache: infoCache } }));
    return userDataDir;
  };
  return { root, make, cacheFile: path.join(root, "profile-cache.json") };
}

test("the token says which profile folder belongs to a host, in any browser", (t) => {
  const { make } = fakeBrowsers(t);
  const chrome = make("chrome", { Default: { name: "Your Chrome", token: "token-chrome-default" }, "Profile 1": { name: "Work", userName: "me@corp.example", token: "token-chrome-work" } });
  const brave = make("brave", { Default: { name: "Brave main", token: "token-brave-default", file: "000008.ldb" } });
  const userDataDirs = [chrome, brave];
  const find = (token) => findProfileDirectory({ userDataDirs, extensionId: EXTENSION_ID, token });

  assert.deepEqual(find("token-chrome-work"), { userDataDir: chrome, profileDir: "Profile 1" });
  assert.deepEqual(find("token-chrome-default"), { userDataDir: chrome, profileDir: "Default" });
  assert.deepEqual(find("token-brave-default"), { userDataDir: brave, profileDir: "Default" }, "a folder called Default in another browser is not mixed up");
  assert.equal(find("token-nobody"), null);
  assert.equal(findProfileDirectory({ userDataDirs, extensionId: "someotherextensionid", token: "token-chrome-work" }), null);
});

test("the profile's name and account come from the browser's Local State", (t) => {
  const { make } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 1": { name: "Work", userName: "me@corp.example", token: "t1" }, Default: { name: "Your Chrome" } });
  assert.deepEqual(profileInfo({ userDataDir: chrome, profileDir: "Profile 1" }), { profileName: "Work", userName: "me@corp.example" });
  assert.deepEqual(profileInfo({ userDataDir: chrome, profileDir: "Default" }), { profileName: "Your Chrome", userName: "" });
  assert.deepEqual(profileInfo({ userDataDir: chrome, profileDir: "Profile 9" }), { profileName: "", userName: "" }, "no entry for that folder");
});

test("an unreadable, missing or odd Local State gives no name instead of an error", (t) => {
  const { root } = fakeBrowsers(t);
  const broken = path.join(root, "broken");
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, "Local State"), "{ not json");
  assert.deepEqual(profileInfo({ userDataDir: broken, profileDir: "Default" }), { profileName: "", userName: "" });
  assert.deepEqual(profileInfo({ userDataDir: path.join(root, "missing"), profileDir: "Default" }), { profileName: "", userName: "" });
  fs.writeFileSync(path.join(broken, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: 5, user_name: ["x"] } } } }));
  assert.deepEqual(profileInfo({ userDataDir: broken, profileDir: "Default" }), { profileName: "", userName: "" });
  assert.equal(findProfileDirectory({ userDataDirs: [path.join(root, "missing")], extensionId: EXTENSION_ID, token: "t" }), null);
});

const reported = (token, extra = {}) => ({ socketPath: "/hosts/1.sock", version: "1", profile: "", label: "", browser: "Chrome", lastFocusedAt: 0, profileToken: token, extensionId: EXTENSION_ID, ...extra });

test("hosts get their profile's name, and the account when the browser knows it, the extension did not send it and the user shared it", (t) => {
  const { make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 1": { name: "Work", userName: "me@corp.example", token: "t-work" }, "Profile 2": { name: "Person 2", token: "t-person" } });
  const [work, person, stranger, plain] = addProfileNames(
    [reported("t-work", { emailShared: true }), reported("t-person", { emailShared: true }), reported("t-unknown"), reported("", { profile: "kept@example.com" })],
    { userDataDirs: [chrome], cacheFile },
  );
  assert.deepEqual([work.profileName, work.profile], ["Work", "me@corp.example"]);
  assert.deepEqual([person.profileName, person.profile], ["Person 2", ""]);
  assert.equal(stranger.profileName, undefined, "a token found nowhere leaves the host as it was");
  assert.equal(plain.profileName, undefined);
  const withEmail = addProfileNames([reported("t-work", { profile: "identity@example.com" })], { userDataDirs: [chrome], cacheFile })[0];
  assert.equal(withEmail.profile, "identity@example.com", "the email Chrome gave the extension is kept");
});

test("the account in the browser's files stays out when the user has not shared the email", (t) => {
  const { make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 1": { name: "Work", userName: "me@corp.example", token: "t-work" } });
  for (const host of [reported("t-work"), reported("t-work", { emailShared: false })]) {
    const [named] = addProfileNames([host], { userDataDirs: [chrome], cacheFile });
    assert.deepEqual([named.profileName, named.profile], ["Work", ""]);
  }
});

test("where a token was found is remembered, so later runs do not look in every profile", (t) => {
  const { make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 1": { name: "Work", token: "t-work" } });
  const options = { userDataDirs: [chrome], cacheFile };
  assert.equal(addProfileNames([reported("t-work")], options)[0].profileName, "Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, "utf8")), { "t-work": { userDataDir: chrome, profileDir: "Profile 1" } });
  if (process.platform !== "win32") assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600); // Windows has no file modes

  // The storage files go, as when Chrome compacts them, but the folder stays: the cache answers.
  fs.rmSync(path.join(chrome, "Profile 1", "Local Extension Settings", EXTENSION_ID, "000003.log"));
  assert.equal(addProfileNames([reported("t-work")], options)[0].profileName, "Work");

  // The name is read afresh each time, so renaming the profile shows up.
  const state = JSON.parse(fs.readFileSync(path.join(chrome, "Local State"), "utf8"));
  state.profile.info_cache["Profile 1"].name = "Client work";
  fs.writeFileSync(path.join(chrome, "Local State"), JSON.stringify(state));
  assert.equal(addProfileNames([reported("t-work")], options)[0].profileName, "Client work");
});

test("a remembered place that is gone is looked for again, and a broken cache is ignored", (t) => {
  const { make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 1": { name: "Work", token: "t-work" } });
  fs.writeFileSync(cacheFile, JSON.stringify({ "t-work": { userDataDir: chrome, profileDir: "Profile 7" } }));
  assert.equal(addProfileNames([reported("t-work")], { userDataDirs: [chrome], cacheFile })[0].profileName, "Work", "Profile 7 has no storage, so it looked again");
  fs.writeFileSync(cacheFile, "garbage");
  assert.equal(addProfileNames([reported("t-work")], { userDataDirs: [chrome], cacheFile })[0].profileName, "Work");
  assert.doesNotThrow(() => addProfileNames([reported("t-work")], { userDataDirs: [chrome], cacheFile: path.join(chrome, "Local State", "not-a-folder", "cache.json") }));
});

test("names are chosen from what the user typed, then Chrome's name and account, then the email", () => {
  assert.equal(hostTitle({ label: "Client work", profileName: "Work", profile: "me@corp.example" }), "Client work");
  assert.equal(hostTitle({ profileName: "Work", profile: "me@corp.example" }), "Work (me@corp.example)");
  assert.equal(hostTitle({ profileName: "Work" }), "Work");
  assert.equal(hostTitle({ profileName: "me@corp.example", profile: "me@corp.example" }), "me@corp.example");
  assert.equal(hostTitle({ profile: "me@corp.example" }), "me@corp.example");
  assert.equal(hostTitle({}), "");
});

test("ids and matching use the name Chrome gives a profile, before the email", () => {
  const hosts = withIds([
    reported("a", { socketPath: "/hosts/1.sock", profileName: "Work", profile: "me@corp.example", lastFocusedAt: 1 }),
    reported("b", { socketPath: "/hosts/2.sock", profileName: "Person 2", lastFocusedAt: 2 }),
    reported("c", { socketPath: "/hosts/3.sock", label: "Mine", profileName: "Person 3", lastFocusedAt: 3 }),
    reported("d", { socketPath: "/hosts/4.sock", profile: "plain@example.com", lastFocusedAt: 0 }),
  ]);
  assert.deepEqual(hosts.map((host) => host.id), ["chrome:work", "chrome:person-2", "chrome:mine", "chrome:plain@example.com"]);
  assert.equal(pickHost(hosts, "work").profileName, "Work");
  assert.equal(pickHost(hosts, "person 2").socketPath, "/hosts/2.sock");
  assert.equal(pickHost(hosts, "person 3").label, "Mine", "Chrome's name still matches when the user typed another");
  assert.equal(pickHost(hosts, "corp.example").profileName, "Work");
});

test("discoverHosts names hosts from the browsers' own files", unixSockets, async (t) => {
  const { make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 3": { name: "Workspace", userName: "me@corp.example", token: "t-3" } });
  const state = tempState(t);
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "1", profile: "", emailShared: true, browser: "Chrome", lastFocusedAt: 5, profileToken: "t-3", extensionId: EXTENSION_ID });
  await state.listen(path.join(state.hostsDir, "2.sock"), { version: "1", profile: "", browser: "Brave", lastFocusedAt: 9 });

  const hosts = await discoverHosts({ ...state, userDataDirs: [chrome], profileCache: cacheFile });
  assert.deepEqual(
    hosts.map(({ id, profileName, profile }) => ({ id, profileName, profile })),
    [
      { id: "chrome:workspace", profileName: "Workspace", profile: "me@corp.example" },
      { id: hosts[1].id, profileName: undefined, profile: "" },
    ],
  );
  assert.match(hosts[1].id, /^brave#[0-9a-f]{6}$/, "a profile nothing is known about still gets an id");
});

test("browserDataDirectories lists the browsers that are installed, in the folders each uses", (t) => {
  const home = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(browserDataDirectories({ home, platform: "darwin" }), []);
  for (const folder of ["Library/Application Support/Google/Chrome Canary", "Library/Application Support/BraveSoftware/Brave-Browser", "Library/Application Support/Microsoft Edge"]) {
    fs.mkdirSync(path.join(home, folder), { recursive: true });
  }
  assert.deepEqual(
    browserDataDirectories({ home, platform: "darwin" }).map((directory) => path.relative(home, directory).replaceAll("\\", "/")),
    ["Library/Application Support/Google/Chrome Canary", "Library/Application Support/BraveSoftware/Brave-Browser", "Library/Application Support/Microsoft Edge"],
  );
  assert.deepEqual(browserDataDirectories({ home, platform: "linux" }), [], "Linux looks in other folders");
  fs.mkdirSync(path.join(home, ".config/google-chrome-beta"), { recursive: true });
  assert.deepEqual(browserDataDirectories({ home, platform: "linux" }).map((directory) => path.relative(home, directory).replaceAll("\\", "/")), [".config/google-chrome-beta"]);
});

test("an extension id that is not 32 letters from a to p is never made into a path", (t) => {
  const { root, make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { Default: { name: "Your Chrome", token: "t-default" } });
  // Where an id with dots and slashes in it would lead: a folder outside the profile with the token.
  const decoy = path.join(root, "decoy");
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(decoy, "000003.log"), "t-decoy");
  const relative = path.relative(path.join(chrome, "Default", "Local Extension Settings"), decoy);
  assert.equal(fs.existsSync(path.join(chrome, "Default", "Local Extension Settings", relative, "000003.log")), true, "the decoy is reachable that way");

  for (const extensionId of [relative, "../../x", "", "short", EXTENSION_ID.toUpperCase(), `${EXTENSION_ID}a`, "abcdefghijklmnopabcdefghijklmnoq", undefined]) {
    assert.equal(findProfileDirectory({ userDataDirs: [chrome], extensionId, token: "t-decoy" }), null, JSON.stringify(extensionId));
    const [host] = addProfileNames([reported("t-decoy", { extensionId })], { userDataDirs: [chrome], cacheFile });
    assert.equal(host.profileName, undefined, JSON.stringify(extensionId));
  }
  assert.equal(fs.existsSync(cacheFile), false, "nothing was found, so nothing was kept");
  assert.equal(findProfileDirectory({ userDataDirs: [chrome], extensionId: EXTENSION_ID, token: "" }), null, "an empty token matches nothing");
});

test("cache entries that are not what this program writes are skipped, not trusted and not a crash", (t) => {
  const { root, make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { "Profile 1": { name: "Work", token: "t-work" } });
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(path.join(elsewhere, "Default", "Local Extension Settings", EXTENSION_ID), { recursive: true });
  const options = { userDataDirs: [chrome], cacheFile };
  const bad = [
    null, 5, "Profile 1", [], ["Profile 1"], {}, { userDataDir: chrome }, { profileDir: "Profile 1" },
    { userDataDir: 5, profileDir: "Profile 1" }, { userDataDir: chrome, profileDir: 5 }, { userDataDir: [chrome], profileDir: "Profile 1" },
    { userDataDir: chrome, profileDir: null }, { userDataDir: chrome, profileDir: "" }, { userDataDir: chrome, profileDir: ".." },
    { userDataDir: chrome, profileDir: "../chrome/Profile 1" }, { userDataDir: elsewhere, profileDir: "Default" },
  ];
  for (const entry of bad) {
    fs.writeFileSync(cacheFile, JSON.stringify({ "t-work": entry }));
    let named;
    assert.doesNotThrow(() => (named = addProfileNames([reported("t-work")], options)[0]), JSON.stringify(entry));
    assert.equal(named.profileName, "Work", `looked again for ${JSON.stringify(entry)}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, "utf8")), { "t-work": { userDataDir: chrome, profileDir: "Profile 1" } }, "and wrote it down properly");
  }
});

test("a cache that is not an object, and tokens named like object properties, are harmless", (t) => {
  const { make, cacheFile } = fakeBrowsers(t);
  const chrome = make("chrome", { Default: { name: "Your Chrome", token: "__proto__" }, "Profile 1": { name: "Work", token: "constructor" } });
  const options = { userDataDirs: [chrome], cacheFile };
  for (const content of ["[1,2]", "42", "null", '"text"', "{ not json"]) {
    fs.writeFileSync(cacheFile, content);
    assert.equal(addProfileNames([reported("constructor")], options)[0].profileName, "Work", content);
  }
  fs.rmSync(cacheFile);
  const [first, second] = addProfileNames([reported("__proto__"), reported("constructor")], options);
  assert.deepEqual([first.profileName, second.profileName], ["Your Chrome", "Work"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).sort(), ["__proto__", "constructor"]);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(addProfileNames([reported("__proto__")], options)[0].profileName, "Your Chrome", "and the cache works the second time");
});

test("on Windows browserDataDirectories looks in the local app data folder, whatever the user's home is", (t) => {
  const home = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(browserDataDirectories({ home, platform: "win32", localAppData: null }), []);
  const localAppData = path.join(home, "somewhere else");
  for (const folder of ["Google/Chrome/User Data", "Microsoft/Edge/User Data", "BraveSoftware/Brave-Browser/User Data"]) fs.mkdirSync(path.join(localAppData, folder), { recursive: true });
  assert.deepEqual(
    browserDataDirectories({ home, platform: "win32", localAppData }).map((directory) => path.relative(localAppData, directory).replaceAll("\\", "/")),
    ["Google/Chrome/User Data", "BraveSoftware/Brave-Browser/User Data", "Microsoft/Edge/User Data"],
  );
  // With no LOCALAPPDATA, Windows keeps browsers under AppData\Local in the user's folder, and not in Linux's .config.
  fs.mkdirSync(path.join(home, "AppData", "Local", "Chromium", "User Data"), { recursive: true });
  fs.mkdirSync(path.join(home, ".config", "chromium"), { recursive: true });
  assert.deepEqual(
    browserDataDirectories({ home, platform: "win32", localAppData: null }).map((directory) => path.relative(home, directory).replaceAll("\\", "/")),
    ["AppData/Local/Chromium/User Data"],
  );
});
