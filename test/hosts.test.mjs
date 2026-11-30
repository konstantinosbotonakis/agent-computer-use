import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BrokerClient } from "../src/broker-client.mjs";
import { describeHost, discoverHosts, pickHost, withIds } from "../src/hosts.mjs";
import { spawn } from "node:child_process";
import { fakeEndpoint, leaveStaleSocket, tempState, unixSockets } from "./fake-hosts.mjs";

// The id of a process that has just ended.
async function deadProcessId() {
  const child = spawn(process.execPath, ["-e", "0"]);
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid;
}

const host = (profile, browser, lastFocusedAt, socketPath = `/hosts/${profile}.sock`) => ({ socketPath, version: "0.3.0", profile, browser, lastFocusedAt });

test("pickHost chooses the profile the user used last", () => {
  const hosts = [host("work@example.com", "Chrome", 100), host("home@example.com", "Chrome", 300), host("old@example.com", "Brave", 200)];
  assert.equal(pickHost(hosts).profile, "home@example.com");
});

test("pickHost goes to the first host on a tie and works with one host", () => {
  assert.equal(pickHost([host("a@example.com", "Chrome", 0), host("b@example.com", "Chrome", 0)]).profile, "a@example.com");
  assert.equal(pickHost([host("", "Chromium", 0)]).browser, "Chromium");
});

test("pickHost matches the profile text against the email or the browser, ignoring case", () => {
  const hosts = [host("work@example.com", "Chrome", 900), host("home@Mail.example", "Brave", 100), host("spare@mail.example", "Brave", 500)];
  assert.equal(pickHost(hosts, "WORK@").profile, "work@example.com");
  assert.equal(pickHost(hosts, "mail.example").profile, "spare@mail.example", "of the matches, the newest wins");
  assert.equal(pickHost(hosts, "brave").profile, "spare@mail.example");
  assert.equal(pickHost(hosts, "  ").profile, "work@example.com", "blank text means no preference");
});

test("pickHost lists the connected profiles when none match, and says so when none are connected", () => {
  const hosts = [host("work@example.com", "Chrome", 1), host("", "Edge", 2)];
  assert.throws(
    () => pickHost(hosts, "nobody"),
    (error) => error.message.includes('"nobody"') && error.message.includes("work@example.com in Chrome") && error.message.includes("no signed-in account in Edge") && error.message.includes("profile_use"),
  );
  assert.throws(() => pickHost([]), /not reachable/);
  assert.throws(() => pickHost([], "work"), /none/);
});

test("describeHost names the account and browser, and the id when there is one", () => {
  assert.equal(describeHost(host("me@example.com", "Edge", 0)), "me@example.com in Edge");
  assert.equal(describeHost(host("", "", 0)), "no signed-in account in an unknown browser");
  assert.equal(describeHost({ ...host("me@example.com", "Edge", 0), id: "edge:me@example.com" }), "me@example.com in Edge (id edge:me@example.com)");
});

test("withIds names a host by its browser and account, and adds a code from the socket only when that is not enough", () => {
  const ids = (list) => withIds(list).map((found) => found.id);
  assert.deepEqual(ids([host("Me@Example.com", "Chrome", 1), host("me@example.com", "Brave", 2), host("me@example.com", "Microsoft Edge", 3)]), [
    "chrome:me@example.com",
    "brave:me@example.com",
    "microsoft-edge:me@example.com",
  ]);

  // Two copies of Chrome signed in to one account (stable and Canary, say) look the same.
  const twins = withIds([host("me@example.com", "Chrome", 1, "/hosts/101.sock"), host("me@example.com", "Chrome", 2, "/hosts/102.sock")]);
  assert.match(twins[0].id, /^chrome:me@example\.com#[0-9a-f]{6}$/);
  assert.notEqual(twins[0].id, twins[1].id);
  assert.equal(withIds([host("me@example.com", "Chrome", 1, "/hosts/101.sock")])[0].id, "chrome:me@example.com", "alone, it needs no code");

  // A profile that is not signed in has no email to use.
  const anonymous = withIds([host("", "Chromium", 1, "/hosts/201.sock"), host("", "Chromium", 2, "/hosts/202.sock"), host("", "", 3, "/hosts/203.sock")]);
  assert.match(anonymous[0].id, /^chromium#[0-9a-f]{6}$/);
  assert.notEqual(anonymous[0].id, anonymous[1].id);
  assert.match(anonymous[2].id, /^browser#[0-9a-f]{6}$/);

  // The code comes from the socket alone, so a host keeps its id while it runs.
  assert.equal(withIds([host("", "Chromium", 5, "/hosts/201.sock")])[0].id, anonymous[0].id);
});

test("pickHost chooses among profiles of several browsers", () => {
  const hosts = withIds([
    host("me@example.com", "Chrome", 100),
    host("me@example.com", "Brave", 300),
    host("work@example.org", "Edge", 200),
    host("", "Chromium", 400),
  ]);
  const picked = (text) => pickHost(hosts, text).id.split("#")[0];
  assert.equal(picked(""), "chromium", "the newest, whichever browser");
  assert.equal(picked("chrome"), "chrome:me@example.com");
  assert.equal(picked("BRAVE"), "brave:me@example.com");
  assert.equal(picked("edge"), "edge:work@example.org", "matches the browser name");
  assert.equal(picked("chromium"), "chromium");
  assert.equal(picked("me@example.com"), "brave:me@example.com", "one account in two browsers: the newest of them");
  assert.equal(picked("example.org"), "edge:work@example.org");
  assert.equal(picked("chrome:me@example.com"), "chrome:me@example.com", "an id picks its own host, though another browser is newer");
  assert.equal(picked("Brave:ME@example.com"), "brave:me@example.com");
});

test("pickHost lets an id that matches exactly win over longer ids that contain it", () => {
  const hosts = withIds([host("me@example.com.example", "Brave", 900), host("me@example.com", "Brave", 100)]);
  assert.equal(pickHost(hosts, "brave:me@example.com").profile, "me@example.com");
  assert.equal(pickHost(hosts, "brave:me@example").profile, "me@example.com.example", "a part of an id is not exact, so the newest match wins");
});

test("pickHost can name the copy of a browser that has a code in its id", () => {
  const hosts = withIds([host("me@example.com", "Chrome", 1, "/hosts/101.sock"), host("me@example.com", "Chrome", 2, "/hosts/102.sock")]);
  for (const found of hosts) assert.equal(pickHost(hosts, found.id).socketPath, found.socketPath);
});

test("discoverHosts returns the hosts that answer and deletes sockets that refuse connections", unixSockets, async (t) => {
  const state = tempState(t);
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "0.3.0", profile: "work@example.com", browser: "Chrome", lastFocusedAt: 5 });
  await state.listen(path.join(state.hostsDir, "3.sock"), { version: "0.3.0", profile: "home@example.com", browser: "Brave", lastFocusedAt: 9 });
  const stale = await leaveStaleSocket(state.hostsDir);

  const hosts = await discoverHosts(state);
  assert.deepEqual(
    hosts.map(({ profile, browser, lastFocusedAt }) => [profile, browser, lastFocusedAt]),
    [
      ["work@example.com", "Chrome", 5],
      ["home@example.com", "Brave", 9],
    ],
  );
  assert.equal(fs.existsSync(stale), false, "the stale socket was deleted");
  assert.deepEqual(fs.readdirSync(state.hostsDir).sort(), ["1.sock", "3.sock"]);
});

test("a socket that refuses connections is only deleted when the process it is named after is gone", unixSockets, async (t) => {
  const state = tempState(t);
  const stale = await leaveStaleSocket(state.hostsDir);
  // The same dead socket, but named after a process that is alive: this one. Another process
  // started the host, and may be about to listen, so the file is not touched.
  const alive = path.join(state.hostsDir, `${process.pid}.sock`);
  fs.renameSync(stale, alive);
  assert.deepEqual(await discoverHosts(state), []);
  assert.equal(fs.existsSync(alive), true, "its process is alive, so it is not stale");

  const gone = path.join(state.hostsDir, `${await deadProcessId()}.sock`);
  fs.renameSync(alive, gone);
  assert.deepEqual(await discoverHosts(state), []);
  assert.equal(fs.existsSync(gone), false, "its process is gone, so it is");
});

test("the old broker.sock, which is named after no process, is deleted when it refuses connections", unixSockets, async (t) => {
  const state = tempState(t);
  fs.renameSync(await leaveStaleSocket(state.dir), state.legacySocket);
  assert.deepEqual(await discoverHosts(state), []);
  assert.equal(fs.existsSync(state.legacySocket), false);
});

test("discoverHosts keeps a host that is slow to answer, but does not offer it", unixSockets, async (t) => {
  const state = tempState(t);
  const slow = path.join(state.hostsDir, "1.sock");
  await state.listen(slow, {}, { silent: true });
  assert.deepEqual(await discoverHosts({ ...state, timeoutMs: 100 }), []);
  assert.equal(fs.existsSync(slow), true);
});

test("discoverHosts fills in the profile fields for an extension that only reports a version", unixSockets, async (t) => {
  const state = tempState(t);
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "0.2.1" });
  const socketPath = path.join(state.hostsDir, "1.sock");
  assert.deepEqual(await discoverHosts(state), withIds([{ socketPath, version: "0.2.1", profile: "", emailShared: false, label: "", browser: "", lastFocusedAt: 0, profileToken: "", extensionId: "" }]));
});

test("discoverHosts falls back to the old broker.sock only when no host has its own socket", unixSockets, async (t) => {
  const state = tempState(t);
  await state.listen(state.legacySocket, { version: "0.2.1" });
  assert.equal((await discoverHosts(state)).length, 1, "used when hosts/ is empty");

  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "0.3.0", profile: "me@example.com", browser: "Chrome", lastFocusedAt: 1 });
  const hosts = await discoverHosts(state);
  assert.deepEqual(
    hosts.map((found) => found.profile),
    ["me@example.com"],
    "ignored once a host has its own socket",
  );
});

test("discoverHosts uses the old socket when every socket in hosts/ was stale", unixSockets, async (t) => {
  const state = tempState(t);
  await leaveStaleSocket(state.hostsDir);
  await state.listen(state.legacySocket, { version: "0.2.1" });
  assert.equal((await discoverHosts(state)).length, 1);
});

test("discoverHosts returns nothing when there is no hosts folder or socket at all", unixSockets, async (t) => {
  const state = tempState(t);
  assert.deepEqual(await discoverHosts({ ...state, hostsDir: path.join(state.dir, "missing") }), []);
});

test("the broker client works in the profile used last, and stays there for the whole session", unixSockets, async (t) => {
  const state = tempState(t);
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "0.3.0", profile: "work@example.com", browser: "Chrome", lastFocusedAt: 100 });
  await state.listen(path.join(state.hostsDir, "2.sock"), { version: "0.3.0", profile: "home@example.com", browser: "Chrome", lastFocusedAt: 200 });
  const client = new BrokerClient({ ...state, profile: "" });
  t.after(() => client.close());

  assert.deepEqual(await client.request("tabs.list"), { answeredBy: "home@example.com" });
  const profiles = await client.listProfiles();
  assert.deepEqual(
    profiles.map(({ profile, inUse }) => [profile, inUse]),
    [
      ["work@example.com", false],
      ["home@example.com", true],
    ],
  );

  // The other profile becomes the newest, but this session does not move.
  await state.listen(path.join(state.hostsDir, "3.sock"), { version: "0.3.0", profile: "new@example.com", browser: "Chrome", lastFocusedAt: 999 });
  assert.deepEqual(await client.request("tabs.list"), { answeredBy: "home@example.com" });
});

test("after its host goes away the broker client does not reconnect to a profile it cannot recognise, and never moves to another", unixSockets, async (t) => {
  const state = tempState(t);
  const first = path.join(state.hostsDir, "1.sock");
  const info = { version: "0.3.0", profile: "work@example.com", browser: "Chrome", lastFocusedAt: 200 };
  const firstHost = await state.listen(first, info);
  await state.listen(path.join(state.hostsDir, "2.sock"), { version: "0.3.0", profile: "home@example.com", browser: "Chrome", lastFocusedAt: 100 });
  const client = new BrokerClient({ ...state, profile: "" });
  t.after(() => client.close());
  assert.deepEqual(await client.request("tabs.list"), { answeredBy: "work@example.com" });

  const closed = new Promise((resolve) => client.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  firstHost.stop();
  await closed;
  // The other profile is there, and the newest now, but this agent's tabs were in the first, and the
  // first sends nothing that would tell it from other profiles once it is gone.
  await assert.rejects(client.request("tabs.list"), /not reachable.*work@example\.com in Chrome.*went away.*will not guess.*Reload the extension.*chrome:\/\/extensions/s);
  assert.equal((await client.listProfiles()).some((host) => host.inUse), false, "nothing is in use while its profile is missing");

  // A host with the same details turns up. It may be that profile, or another one with the same account.
  await state.listen(path.join(state.hostsDir, "3.sock"), info);
  await assert.rejects(client.request("tabs.list"), /went away.*will not guess/s);

  // Choosing the profile again, on purpose, is how the agent goes on.
  await client.switchTo(await client.resolveHost("work@example.com"));
  assert.deepEqual(await client.request("tabs.list"), { answeredBy: "work@example.com" });
});

test("the broker client follows AGENT_COMPUTER_USE_PROFILE and explains a profile that is not connected", unixSockets, async (t) => {
  const state = tempState(t);
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "0.3.0", profile: "work@example.com", browser: "Chrome", lastFocusedAt: 100 });
  await state.listen(path.join(state.hostsDir, "2.sock"), { version: "0.3.0", profile: "home@example.com", browser: "Brave", lastFocusedAt: 200 });

  const work = new BrokerClient({ ...state, profile: "work@" });
  t.after(() => work.close());
  assert.deepEqual(await work.request("tabs.list"), { answeredBy: "work@example.com" });
  assert.equal((await work.listProfiles()).find((host) => host.inUse).profile, "work@example.com");

  const nobody = new BrokerClient({ ...state, profile: "nobody" });
  await assert.rejects(nobody.request("tabs.list"), /nobody.*work@example\.com in Chrome.*home@example\.com in Brave/);
  assert.equal((await nobody.listProfiles()).some((host) => host.inUse), false);
});

test("the broker client says Chrome is not reachable when no profile is connected", unixSockets, async (t) => {
  const state = tempState(t);
  const client = new BrokerClient({ ...state, profile: "" });
  await assert.rejects(client.request("tabs.list"), /not reachable/);
  await assert.rejects(client.listProfiles(), /not reachable/);
});

test("pickHost can leave the list of profiles out of its error", () => {
  const hosts = withIds([host("work@example.com", "Chrome", 1), host("home@example.com", "Brave", 2)]);
  assert.throws(() => pickHost(hosts, "nobody", { list: false }), (error) => error.message === "The profile AGENT_COMPUTER_USE_PROFILE names is not connected.");
  assert.throws(() => pickHost(hosts, "nobody"), /work@example\.com in Chrome.*home@example\.com in Brave.*profile_use/s, "the list is still there by default");
  assert.equal(pickHost(hosts, "brave", { list: false }).browser, "Brave", "a match is a match either way");
});

test("a host's temporary socket name is removed when its process is gone, and only then", unixSockets, async (t) => {
  const state = tempState(t);
  const dead = await deadProcessId();
  const files = {
    dead: path.join(state.hostsDir, `${dead}.sock.tmp`),
    alive: path.join(state.hostsDir, `${process.pid}.sock.tmp`),
    notAPid: path.join(state.hostsDir, "notes.sock.tmp"),
    partlyNumber: path.join(state.hostsDir, `${dead}x.sock.tmp`),
    otherSuffix: path.join(state.hostsDir, `${dead}.tmp`),
    deadSocketSuffixOnly: path.join(state.hostsDir, `${dead}.sock.tmp.bak`),
  };
  for (const file of Object.values(files)) fs.writeFileSync(file, "");

  assert.deepEqual(await discoverHosts(state), []);
  assert.equal(fs.existsSync(files.dead), false, "left by a host that died before it was listening");
  for (const keep of ["alive", "notAPid", "partlyNumber", "otherSuffix", "deadSocketSuffixOnly"]) {
    assert.equal(fs.existsSync(files[keep]), true, `${keep} is not a dead host's temporary socket, so it stays`);
  }
});

test("a socket that is not yet listening is not offered, and its host's temporary name is not mistaken for a gone one", unixSockets, async (t) => {
  const state = tempState(t);
  // The process id in <pid>.sock.tmp is read the same way as in <pid>.sock, so a live host's file stays.
  const starting = path.join(state.hostsDir, `${process.pid}.sock.tmp`);
  fs.writeFileSync(starting, "");
  const live = await state.listen(path.join(state.hostsDir, "1.sock"), { version: "t", profile: "me@example.com", browser: "Chrome" });
  const hosts = await discoverHosts(state);
  assert.deepEqual(hosts.map((found) => path.basename(found.socketPath)), ["1.sock"]);
  assert.equal(fs.existsSync(starting), true);
  assert.ok(live);
});

test("a name the user gave a profile is what hosts are called, and what they are matched by", () => {
  const hosts = withIds([
    { ...host("me@example.com", "Chrome", 100), label: "Work" },
    { ...host("me@example.com", "Chrome", 300), label: "Home" },
    { ...host("", "Brave", 200), label: "Side project" },
    host("plain@example.com", "Edge", 50),
  ]);
  assert.deepEqual(
    hosts.map((found) => found.id),
    ["chrome:work", "chrome:home", "brave:side-project", "edge:plain@example.com"],
  );
  assert.equal(describeHost(hosts[0]), "Work in Chrome (id chrome:work)");
  assert.equal(describeHost(hosts[3]), "plain@example.com in Edge (id edge:plain@example.com)");
  assert.equal(pickHost(hosts, "work").label, "Work");
  assert.equal(pickHost(hosts, "SIDE").browser, "Brave");
  assert.equal(pickHost(hosts, "me@example.com").label, "Home", "the account still matches, and the newest of the two wins");
  assert.equal(pickHost(hosts, "chrome:work").label, "Work");
});

test("two profiles with the same name in one browser are told apart by a code", () => {
  const [first, second] = withIds([
    { ...host("a@example.com", "Chrome", 1, "/hosts/1.sock"), label: "Work" },
    { ...host("b@example.com", "Chrome", 2, "/hosts/2.sock"), label: "Work" },
  ]);
  assert.match(first.id, /^chrome:work#[0-9a-f]{6}$/);
  assert.notEqual(first.id, second.id);
});

// A Windows host listens on a named pipe, which is not a file, so it leaves hosts/<pid>.pipe for agents to
// find. These tests put a fake host where the pipe would be (on Windows a real pipe, elsewhere a socket
// file) and point discoverHosts at it through pipePath, so they run on every system.
test("a host's marker file leads discoverHosts to its pipe, and what the file holds is never used", async (t) => {
  const state = tempState(t);
  const pipe = fakeEndpoint(state, "work");
  await state.listen(pipe, { version: "0.3.0", profile: "work@example.com", browser: "Chrome", lastFocusedAt: 5 });
  const marker = path.join(state.hostsDir, "4242.pipe");
  fs.writeFileSync(marker, "an address that would send an agent somewhere else");
  const asked = [];
  const pipePath = (pid) => {
    asked.push(pid);
    return pipe;
  };

  const hosts = await discoverHosts({ ...state, platform: "win32", pipePath });
  assert.deepEqual(
    hosts.map(({ socketPath, profile, id }) => [socketPath, profile, id]),
    [[pipe, "work@example.com", "chrome:work@example.com"]],
    "the host is reached at the pipe made from its process id",
  );
  assert.deepEqual(asked, [4242], "the process id in the file's name, as a number");
  assert.equal(fs.existsSync(marker), true, "a marker of a host that answered is kept");
});

test("a marker whose pipe is gone is deleted when its process is gone, and only then", async (t) => {
  const state = tempState(t);
  const dead = await deadProcessId();
  const files = {
    dead: `${dead}.pipe`,
    alive: `${process.pid}.pipe`,
    notAPid: "notes.pipe",
    partlyNumber: `${dead}x.pipe`,
    otherSuffix: `${dead}.pipe.bak`,
  };
  for (const name of Object.values(files)) fs.writeFileSync(path.join(state.hostsDir, name), "");
  const asked = [];
  const nobody = fakeEndpoint(state, "nobody-listens-here");
  const pipePath = (pid) => {
    asked.push(pid);
    return nobody;
  };

  assert.deepEqual(await discoverHosts({ ...state, platform: "win32", pipePath }), []);
  assert.deepEqual([...asked].sort(), [dead, process.pid].sort(), "only names that are a process id lead anywhere");
  assert.equal(fs.existsSync(path.join(state.hostsDir, files.dead)), false, "left by a host that died");
  for (const keep of ["alive", "notAPid", "partlyNumber", "otherSuffix"]) {
    assert.equal(fs.existsSync(path.join(state.hostsDir, files[keep])), true, `${keep} is not a dead host's marker, so it stays`);
  }
});

test("the old broker pipe is used only when no host has a marker of its own, and a marker that was stale does not count", async (t) => {
  const state = tempState(t);
  const broker = fakeEndpoint(state, "broker");
  await state.listen(broker, { version: "0.2.1" });
  const pipe = fakeEndpoint(state, "new");
  await state.listen(pipe, { version: "0.3.0", profile: "me@example.com", browser: "Chrome", lastFocusedAt: 1 });
  const options = { ...state, platform: "win32", legacySocket: broker, pipePath: (pid) => (pid === process.pid ? pipe : fakeEndpoint(state, "gone")) };

  assert.deepEqual((await discoverHosts(options)).map((found) => found.socketPath), [broker], "with no marker, the old broker answers");

  const dead = await deadProcessId();
  fs.writeFileSync(path.join(state.hostsDir, `${dead}.pipe`), "");
  assert.deepEqual((await discoverHosts(options)).map((found) => found.socketPath), [broker], "a marker of a host that died is deleted, and counts for nothing");
  assert.equal(fs.existsSync(path.join(state.hostsDir, `${dead}.pipe`)), false);

  fs.writeFileSync(path.join(state.hostsDir, `${process.pid}.pipe`), "");
  assert.deepEqual((await discoverHosts(options)).map((found) => found.socketPath), [pipe], "a host with a marker hides the old broker");
});


test("a .pipe file is a host's marker only on Windows, and is left alone anywhere else", async (t) => {
  const state = tempState(t);
  const marker = path.join(state.hostsDir, `${await deadProcessId()}.pipe`);
  fs.writeFileSync(marker, "");
  const pipePath = () => {
    throw new Error("a marker led somewhere on a system that has none");
  };
  for (const platform of ["linux", "darwin"]) assert.deepEqual(await discoverHosts({ ...state, platform, pipePath }), []);
  assert.equal(fs.existsSync(marker), true, "not deleted, though its process is gone");
});
