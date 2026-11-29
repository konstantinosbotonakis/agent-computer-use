import assert from "node:assert/strict";
import { test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { createFakeBroker } from "./fake-broker.mjs";

test("after the user stops the agent on a tab, tools refuse it until the tab is claimed again", async () => {
  const broker = createFakeBroker();
  const browser = new Browser(broker);
  await browser.claimTab(5);

  broker.emit("tab.released", { tabId: 5, reason: "canceled_by_user" });
  for (const run of [() => browser.snapshot(5), () => browser.evaluate(5, { expression: "1" }), () => browser.consoleMessages(5, {})]) {
    await assert.rejects(run(), /user stopped agent control of tab 5.*tab_claim/);
  }
  const attachesBefore = broker.operations("tabs.attach").length;

  // The user says carry on, and the agent claims the tab again.
  await browser.claimTab(5);
  assert.equal(broker.operations("tabs.attach").length, attachesBefore + 1);
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/);
});

test("only a stop by the user is remembered: other releases and closing the tab are not", async () => {
  const broker = createFakeBroker();
  const browser = new Browser(broker);
  await browser.claimTab(5);
  broker.emit("tab.released", { tabId: 5 });
  assert.match(await browser.evaluate(5, { expression: "1" }), /Title/, "released by Release all in the popup, not stopped");

  broker.emit("tab.released", { tabId: 8, reason: "canceled_by_user" });
  broker.emit("tab.closed", { tabId: 8 });
  assert.match(await browser.evaluate(8, { expression: "1" }), /Title/, "closing the tab forgets the stop");
});
