import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { BrokerClient } from "../src/broker-client.mjs";
import { Browser } from "../src/browser.mjs";
import { eventually, tempState, unixSockets } from "./fake-hosts.mjs";

// Two browsers, each with a host that answers requests. Pings from a client looking for hosts open
// connections for a moment, so tests wait for the counts to settle.
async function twoBrowsers(t) {
  const state = tempState(t);
  const chrome = await state.listen(path.join(state.hostsDir, "1.sock"), { version: "t", profile: "me@example.com", browser: "Chrome", lastFocusedAt: 200 });
  const brave = await state.listen(path.join(state.hostsDir, "2.sock"), { version: "t", profile: "me@example.com", browser: "Brave", lastFocusedAt: 100 });
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  const browser = new Browser(broker);
  // The browser whose host answers the next request, which also connects the client if it is not.
  const whoAnswers = async () => {
    await broker.request("tabs.list");
    return broker.host.browser;
  };
  return { state, chrome, brave, broker, browser, whoAnswers };
}

// Takes control of a tab. The fake hosts cannot play the rest of claimTab, which reads the page,
// so that part fails after the tab has been recorded as the agent's.
const claim = (browser, tabId) => browser.claimTab(tabId).catch(() => {});

test("switchTo moves the client to another host and closes the old connection", unixSockets, async (t) => {
  const { chrome, brave, broker, whoAnswers } = await twoBrowsers(t);
  assert.equal(await whoAnswers(), "Chrome", "starts in the profile used last");
  await eventually(() => chrome.openConnections() === 1, "pings closing");

  await broker.switchTo(await broker.resolveHost("brave"));
  await eventually(() => chrome.openConnections() === 0, "the old connection closing");
  assert.equal(await whoAnswers(), "Brave");
  await eventually(() => brave.openConnections() === 1, "the new connection settling");
});

test("a profile chosen with switchTo that sends no token is not reconnected to when its host goes away", unixSockets, async (t) => {
  const { state, brave, broker, whoAnswers } = await twoBrowsers(t);
  await broker.switchTo(await broker.resolveHost("brave:me@example.com"));
  assert.equal(await whoAnswers(), "Brave");

  const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  brave.stop();
  await closed;
  // Chrome is the newest now, and a Brave host with the same details has started on a new socket.
  // The agent chose Brave, but nothing says that this is the Brave it chose.
  await state.listen(path.join(state.hostsDir, "3.sock"), { version: "t", profile: "me@example.com", browser: "Brave", lastFocusedAt: 1 });
  await assert.rejects(broker.request("tabs.list"), /went away.*will not guess/s);
});

test("useProfile switches when the agent controls no tabs, and says nothing changed when it is already there", unixSockets, async (t) => {
  const { chrome, brave, browser, whoAnswers } = await twoBrowsers(t);
  await browser.listTabs();

  const same = await browser.useProfile("chrome");
  assert.deepEqual([same.switched, same.released, same.host.browser], [false, 0, "Chrome"]);
  await eventually(() => chrome.openConnections() === 1, "pings closing");

  const moved = await browser.useProfile("BRAVE");
  assert.deepEqual([moved.switched, moved.released, moved.host.browser], [true, 0, "Brave"]);
  assert.equal(await whoAnswers(), "Brave");
  await eventually(() => chrome.openConnections() === 0, "the old connection closing");
  await eventually(() => brave.openConnections() === 1, "the new connection settling");
});

test("useProfile refuses while the agent controls tabs in the current profile, and keeps it there", unixSockets, async (t) => {
  const { chrome, browser, whoAnswers } = await twoBrowsers(t);
  await claim(browser, 5);
  await claim(browser, 6);

  await assert.rejects(browser.useProfile("brave"), (error) => /still control 2 tab\(s\) in me@example\.com in Chrome/.test(error.message) && /tab ids 5, 6/.test(error.message) && /releaseTabs/.test(error.message));
  assert.equal(await whoAnswers(), "Chrome");
  await eventually(() => chrome.openConnections() === 1, "pings closing");

  // Already in that profile, there is nothing to release, so tabs do not matter.
  assert.equal((await browser.useProfile("chrome")).switched, false);
});

test("useProfile with releaseTabs lets go of the tabs and moves", unixSockets, async (t) => {
  const { chrome, browser, whoAnswers } = await twoBrowsers(t);
  await claim(browser, 5);

  const moved = await browser.useProfile("brave", { releaseTabs: true });
  assert.deepEqual([moved.switched, moved.released], [true, 1]);
  assert.equal(await whoAnswers(), "Brave");
  await eventually(() => chrome.openConnections() === 0, "the old connection closing");

  // The old tabs are not the agent's any more, so it can move back without releasing anything.
  assert.equal((await browser.useProfile("chrome")).switched, true);
});

test("useProfile works again once the agent has closed its tabs", unixSockets, async (t) => {
  const { browser, whoAnswers } = await twoBrowsers(t);
  await claim(browser, 5);
  await browser.closeTab(5);
  assert.equal((await browser.useProfile("brave")).released, 0);
  assert.equal(await whoAnswers(), "Brave");
});

test("useProfile explains a profile that is not connected, and stays where it was", unixSockets, async (t) => {
  const { browser, whoAnswers } = await twoBrowsers(t);
  await assert.rejects(browser.useProfile("firefox"), /No connected browser profile matches "firefox".*me@example\.com in Chrome.*me@example\.com in Brave.*profile_use/s);
  assert.equal(await whoAnswers(), "Chrome");
});

test("switchTo waits for a connection that is being made, so it does not end up on the old host", unixSockets, async (t) => {
  const { chrome, brave, broker, whoAnswers } = await twoBrowsers(t);
  const first = broker.request("tabs.list").catch((error) => error); // starts connecting to Chrome
  const moving = broker.switchTo(await broker.resolveHost("brave"));
  await Promise.all([first, moving]);

  assert.equal(await whoAnswers(), "Brave", "the switch stuck");
  await eventually(() => chrome.openConnections() === 0, "the connection to Chrome closing");
  await eventually(() => brave.openConnections() === 1, "the connection to Brave settling");
});

// Two hosts that send no token (older extensions, or storage that cannot be read) in one browser and
// one account look exactly alike. Only the socket tells them apart.
async function twoTokenlessHosts(t) {
  const state = tempState(t);
  const same = { version: "t", profile: "me@example.com", browser: "Chrome" };
  const one = await state.listen(path.join(state.hostsDir, "1.sock"), { ...same, answeredBy: "host one", lastFocusedAt: 300 });
  const two = await state.listen(path.join(state.hostsDir, "2.sock"), { ...same, answeredBy: "host two", lastFocusedAt: 200 });
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  const answeredBy = async () => (await broker.request("tabs.list")).answeredBy;
  return { state, one, two, broker, browser: new Browser(broker), answeredBy };
}

test("profile_use between hosts that look alike really moves to the one chosen", unixSockets, async (t) => {
  const { one, broker, browser, answeredBy } = await twoTokenlessHosts(t);
  assert.equal(await answeredBy(), "host one", "the newest, to begin with");
  const [first, second] = await broker.listProfiles();
  assert.match(first.id, /^chrome:me@example\.com#[0-9a-f]{6}$/);
  assert.notEqual(first.id, second.id);

  const moved = await browser.useProfile(second.id);
  assert.equal(moved.switched, true);
  assert.equal(moved.host.socketPath, second.socketPath);
  assert.equal(await answeredBy(), "host two", "the connection is to the host that was chosen, not the first with the same key");
  assert.equal(broker.host.socketPath, second.socketPath);
  await eventually(() => one.openConnections() === 0, "the first host's connection closing");

  const back = await browser.useProfile(first.id);
  assert.equal(back.switched, true);
  assert.equal(await answeredBy(), "host one");
});

test("when the host it was on goes, a client does not take a host that looks like it, even on the same socket", unixSockets, async (t) => {
  const { state, one, two, broker, answeredBy } = await twoTokenlessHosts(t);
  assert.equal(await answeredBy(), "host one");
  const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  one.stop();
  await closed;

  // The other host is the same browser and account, but may not be the profile this agent was in.
  await assert.rejects(broker.request("tabs.list"), /went away.*will not guess/s);
  assert.equal((await broker.listProfiles()).some((host) => host.inUse), false);

  // A host on the same socket is not the one it was on either: process ids are used again.
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "t", profile: "me@example.com", browser: "Chrome", answeredBy: "host one again", lastFocusedAt: 1 });
  await assert.rejects(broker.request("tabs.list"), /went away.*will not guess/s);
  assert.ok(two);

  // Choosing a profile again is how the agent goes on, and then that choice is the one it is in.
  const [, second] = await broker.listProfiles();
  const moved = await new Browser(broker).useProfile(second.id);
  assert.equal(moved.switched, true);
  assert.equal(await answeredBy(), "host two");
});

test("a lookalike that starts after the client was pinned is never taken over from it", unixSockets, async (t) => {
  const state = tempState(t);
  const same = { version: "t", profile: "", browser: "" }; // what an old extension's ping comes to
  const a = await state.listen(path.join(state.hostsDir, "1.sock"), { ...same, answeredBy: "host A" });
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  assert.equal((await broker.request("tabs.list")).answeredBy, "host A", "the client is working in A");

  await state.listen(path.join(state.hostsDir, "2.sock"), { ...same, answeredBy: "host B" }); // B starts later
  const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  a.stop();
  await closed;

  await assert.rejects(broker.request("tabs.list"), (error) => /went away.*will not guess.*Reload the extension/s.test(error.message) && !/host B/.test(error.message));
  assert.equal(broker.host, null, "it is not connected to B, or to anything");
  assert.equal((await broker.listProfiles()).some((host) => host.inUse), false);
});

test("a single host without a token that restarts is not reconnected to either, because it cannot be told from another", unixSockets, async (t) => {
  const state = tempState(t);
  const info = { version: "t", profile: "me@example.com", browser: "Chrome", answeredBy: "before" };
  const first = await state.listen(path.join(state.hostsDir, "1.sock"), info);
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  assert.equal((await broker.request("tabs.list")).answeredBy, "before");
  const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  first.stop();
  await closed;
  await state.listen(path.join(state.hostsDir, "7.sock"), { ...info, answeredBy: "after" });
  await assert.rejects(broker.request("tabs.list"), /went away.*Reload the extension/s);
});

test("with switching turned off, the error for a profile that is not connected lists nothing and names no tool", unixSockets, async (t) => {
  const state = tempState(t);
  await state.listen(path.join(state.hostsDir, "1.sock"), { version: "t", profile: "work@example.com", browser: "Chrome", lastFocusedAt: 1 });
  const locked = new BrokerClient({ ...state, profile: "nobody", switching: false });
  await assert.rejects(locked.request("tabs.list"), (error) => error.message === "The profile AGENT_COMPUTER_USE_PROFILE names is not connected.");

  const open = new BrokerClient({ ...state, profile: "nobody" });
  await assert.rejects(open.request("tabs.list"), /work@example\.com in Chrome.*profile_use/s, "with switching on, the list and the hint stay");
});

test("the error for a lost profile tells the agent to ask the user, and does not send it to profile_use", unixSockets, async (t) => {
  for (const switching of [true, false]) {
    const state = tempState(t);
    const only = await state.listen(path.join(state.hostsDir, "1.sock"), { version: "t", profile: "me@example.com", browser: "Chrome" });
    const broker = new BrokerClient({ ...state, profile: "", switching });
    t.after(() => broker.close());
    await broker.request("tabs.list");
    const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
    only.stop();
    await closed;
    await assert.rejects(broker.request("tabs.list"), (error) => /went away.*Reload the extension.*Ask the user which profile to use\.$/s.test(error.message) && !/profile_use/.test(error.message), `switching ${switching}`);
  }
});

// Two profiles of one browser and one account, told apart only by the token each extension sent.
test("a client recognises its profile by the extension's token, and nothing else counts after a restart", unixSockets, async (t) => {
  const state = tempState(t);
  const same = { version: "t", profile: "me@example.com", browser: "Chrome" };
  const first = await state.listen(path.join(state.hostsDir, "1.sock"), { ...same, profileToken: "token-one", lastFocusedAt: 300 });
  await state.listen(path.join(state.hostsDir, "2.sock"), { ...same, profileToken: "token-two", lastFocusedAt: 200 });
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  await broker.request("tabs.list");
  assert.equal(broker.host.profileToken, "token-one", "the newest profile was picked the first time");

  const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  first.stop();
  await closed;
  // The other profile has the same browser and account, and is now the only one. It is not this one.
  await assert.rejects(broker.request("tabs.list"), /is not connected, and the agent stays with it/);

  // The first profile comes back on a new socket, much less recently used than the other.
  await state.listen(path.join(state.hostsDir, "3.sock"), { ...same, profileToken: "token-one", lastFocusedAt: 1 });
  await broker.request("tabs.list");
  assert.equal(broker.host.profileToken, "token-one");

  assert.equal((await broker.listProfiles()).find((host) => host.inUse).profileToken, "token-one");
});

test("switchTo moves the pin to the token of the new profile", unixSockets, async (t) => {
  const state = tempState(t);
  const same = { version: "t", profile: "me@example.com", browser: "Chrome" };
  await state.listen(path.join(state.hostsDir, "1.sock"), { ...same, profileToken: "token-one", lastFocusedAt: 300 });
  const second = await state.listen(path.join(state.hostsDir, "2.sock"), { ...same, profileToken: "token-two", lastFocusedAt: 200 });
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  await broker.request("tabs.list");
  await broker.switchTo((await broker.listProfiles()).find((host) => host.profileToken === "token-two"));
  await broker.request("tabs.list");
  assert.equal(broker.host.profileToken, "token-two");

  const closed = new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  second.stop();
  await closed;
  await assert.rejects(broker.request("tabs.list"), /is not connected/, "the first profile is there and newer, but this agent moved to the second");
});

// A copied profile folder copies the extension's storage, and the token in it with it, so the original
// and the copy send the same token and look exactly alike.
async function originalAndCopy(t, { copyAtStart = true } = {}) {
  const state = tempState(t);
  const same = { version: "t", profile: "me@example.com", browser: "Chrome", profileToken: "token-T" };
  const original = await state.listen(path.join(state.hostsDir, "1.sock"), { ...same, answeredBy: "the original", lastFocusedAt: 300 });
  const copy = copyAtStart ? await state.listen(path.join(state.hostsDir, "2.sock"), { ...same, answeredBy: "the copy", lastFocusedAt: 200 }) : null;
  const broker = new BrokerClient({ ...state, profile: "" });
  t.after(() => broker.close());
  assert.equal((await broker.request("tabs.list")).answeredBy, "the original", "the client starts in the one used last");
  const closed = () => new Promise((resolve) => broker.onEvent(({ event }) => event === "bridge.closed" && resolve()));
  return { state, same, original, copy, broker, closed };
}

test("when the original goes and a copy of its profile folder is still there, the client does not move to the copy", unixSockets, async (t) => {
  const { original, broker, closed } = await originalAndCopy(t);
  const gone = closed();
  original.stop();
  await gone;
  await assert.rejects(broker.request("tabs.list"), (error) => /went away.*another connected profile sends the same token.*likely a copied Chrome profile folder.*will not guess.*Ask the user which profile to use\.$/s.test(error.message) && !/the copy|Reload the extension/.test(error.message));
  assert.equal(broker.host, null);
  assert.equal((await broker.listProfiles()).some((host) => host.inUse), false);
});

test("when the original restarts on a new socket, the copy does not win by coming first in the folder", unixSockets, async (t) => {
  const { state, same, original, broker, closed } = await originalAndCopy(t, { copyAtStart: false });
  await state.listen(path.join(state.hostsDir, "6.sock"), { ...same, answeredBy: "the copy", lastFocusedAt: 200 }); // the copy starts, and sorts first
  const gone = closed();
  original.stop();
  await gone;
  await state.listen(path.join(state.hostsDir, "7.sock"), { ...same, answeredBy: "the original, restarted", lastFocusedAt: 400 });
  await assert.rejects(broker.request("tabs.list"), /More than one connected profile sends the token.*likely a copied Chrome profile folder.*will not guess.*Ask the user which profile to use\./s);
  assert.equal(broker.host, null);
});

test("a copy that was there from the start makes the client refuse a restarted original as well", unixSockets, async (t) => {
  const { state, same, original, broker, closed } = await originalAndCopy(t);
  const gone = closed();
  original.stop();
  await gone;
  await state.listen(path.join(state.hostsDir, "7.sock"), { ...same, answeredBy: "the original, restarted", lastFocusedAt: 400 });
  await assert.rejects(broker.request("tabs.list"), /went away.*same token.*copied Chrome profile folder.*will not guess/s);
});

test("a host chosen with switchTo is reached by its socket among hosts that send the same token, and is not replaced by the other if it goes", unixSockets, async (t) => {
  const { copy: copyHost, broker, closed } = await originalAndCopy(t);
  const [original, copy] = await broker.listProfiles();
  assert.notEqual(original.id, copy.id, "the ids carry a code, since the token does not tell them apart");
  await broker.switchTo(copy);
  assert.equal((await broker.request("tabs.list")).answeredBy, "the copy", "the one that was chosen, not the first with the token");
  assert.equal(broker.host.socketPath, copy.socketPath);

  const gone = closed();
  copyHost.stop();
  await gone;
  await assert.rejects(broker.request("tabs.list"), /went away.*same token.*copied Chrome profile folder.*will not guess/s);
  assert.equal(broker.host, null, "the original is still there, and is not taken instead");
});

test("a copy that starts after the client chose its profile cannot be told from the original if the original goes before they were seen together", unixSockets, async (t) => {
  // This is the limit of what can be checked. The client only looks at what is connected when it
  // connects, so a copy that appears later, and an original that goes before the next look, leave
  // one host with the token, and that is taken to be the profile the agent was in.
  const { state, same, original, broker, closed } = await originalAndCopy(t, { copyAtStart: false });
  await state.listen(path.join(state.hostsDir, "2.sock"), { ...same, answeredBy: "the copy", lastFocusedAt: 200 });
  const gone = closed();
  original.stop();
  await gone;
  assert.equal((await broker.request("tabs.list")).answeredBy, "the copy");
});
