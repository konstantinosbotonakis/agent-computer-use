import assert from "node:assert/strict";
import { test } from "node:test";
import { Browser } from "../src/browser.mjs";
import { createFakeBroker } from "./fake-broker.mjs";

// Drives navigate() with scripted events. script(broker) runs when Page.navigate (or reload) is
// sent, and returns what the command answers. The events it emits arrive before that answer.
async function navigation({ command = "Page.navigate", script, args = { url: "https://example.com/next" } }) {
  const broker = createFakeBroker({
    cdp: {
      [command]: () => script(broker),
      "Page.getNavigationHistory": { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }] },
      "Page.navigateToHistoryEntry": () => script(broker),
    },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);
  const started = Date.now();
  const summary = await browser.navigate(5, args);
  return { summary, elapsed: Date.now() - started, broker };
}

const frameNavigated = (loaderId, extra = {}) => ({ frame: { id: "main-frame", loaderId, url: "https://example.com/next" }, ...extra });

test("a navigation is done when the main frame commits its loader and then loads", async () => {
  const { summary, elapsed } = await navigation({
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2"));
      broker.cdpEvent(5, "Page.loadEventFired", { timestamp: 1 });
      return { frameId: "main-frame", loaderId: "L2" };
    },
  });
  assert.match(summary, /Navigation finished\./);
  assert.ok(elapsed < 2000);
});

test("a load that finished before the navigation committed does not end the wait", async () => {
  let finished = false;
  const running = navigation({
    script: (broker) => {
      broker.cdpEvent(5, "Page.loadEventFired", { timestamp: 1 }); // the old page
      broker.cdpEvent(5, "Page.frameStoppedLoading", { frameId: "main-frame" });
      setTimeout(() => {
        broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2"));
        setTimeout(() => {
          finished = true;
          broker.cdpEvent(5, "Page.loadEventFired", { timestamp: 2 });
        }, 150);
      }, 150);
      return { frameId: "main-frame", loaderId: "L2" };
    },
  });
  await running;
  assert.equal(finished, true, "it waited for the load of the new page");
});

test("a commit with another loader id is not the navigation that was asked for", async () => {
  let ours = false;
  await navigation({
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("OTHER")); // a redirect target, say
      broker.cdpEvent(5, "Page.loadEventFired", {});
      setTimeout(() => {
        ours = true;
        broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2"));
        broker.cdpEvent(5, "Page.loadEventFired", {});
      }, 150);
      return { frameId: "main-frame", loaderId: "L2" };
    },
  });
  assert.equal(ours, true);
});

test("events from an iframe do not end the wait for the page", async () => {
  let pageLoaded = false;
  await navigation({
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2"));
      broker.cdpEvent(5, "Page.navigatedWithinDocument", { frameId: "an-iframe", url: "about:blank#x" });
      broker.cdpEvent(5, "Page.frameStoppedLoading", { frameId: "an-iframe" });
      setTimeout(() => {
        pageLoaded = true;
        broker.cdpEvent(5, "Page.frameStoppedLoading", { frameId: "main-frame" });
      }, 150);
      return { frameId: "main-frame", loaderId: "L2" };
    },
  });
  assert.equal(pageLoaded, true);
});

test("an iframe's own commit is not a commit of the page", async () => {
  let pageLoaded = false;
  await navigation({
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", { frame: { id: "an-iframe", parentId: "main-frame", loaderId: "L2" } });
      broker.cdpEvent(5, "Page.loadEventFired", {});
      setTimeout(() => {
        pageLoaded = true;
        broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2"));
        broker.cdpEvent(5, "Page.loadEventFired", {});
      }, 150);
      return { frameId: "main-frame", loaderId: "L2" };
    },
  });
  assert.equal(pageLoaded, true);
});

test("a navigation with no loader id only changed the address within the page, so it returns at once", async () => {
  const { summary, elapsed } = await navigation({ script: () => ({ frameId: "main-frame" }), args: { url: "https://example.com/#section" } });
  assert.match(summary, /Navigation finished\./);
  assert.ok(elapsed < 1000);
});

test("a failed navigation is reported", async () => {
  await assert.rejects(navigation({ script: () => ({ frameId: "main-frame", errorText: "net::ERR_NAME_NOT_RESOLVED" }) }), /Navigation failed: net::ERR_NAME_NOT_RESOLVED/);
});

test("reload, which gives no loader id, finishes when the main frame commits and loads, or changes within the document", async () => {
  const reloaded = await navigation({
    command: "Page.reload",
    args: { action: "reload" },
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("ANY"));
      broker.cdpEvent(5, "Page.loadEventFired", {});
      return {};
    },
  });
  assert.ok(reloaded.elapsed < 2000);

  const sameDocument = await navigation({
    args: { action: "back" },
    script: (broker) => {
      broker.cdpEvent(5, "Page.navigatedWithinDocument", { frameId: "main-frame", url: "https://example.com/#a" });
      return {};
    },
  });
  assert.ok(sameDocument.elapsed < 2000);
});

test("a page restored from the back/forward cache finishes the wait without a load event", async () => {
  const { elapsed } = await navigation({
    args: { action: "back" },
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L1", { type: "BackForwardCacheRestore" }));
      return {};
    },
  });
  assert.ok(elapsed < 2000);
});

test("a script of the new page changing its address does not end a reload's wait before the page has loaded", async () => {
  let loaded = false;
  await navigation({
    command: "Page.reload",
    args: { action: "reload" },
    script: (broker) => {
      broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2"));
      broker.cdpEvent(5, "Page.navigatedWithinDocument", { frameId: "main-frame", url: "https://example.com/#router" });
      setTimeout(() => {
        loaded = true;
        broker.cdpEvent(5, "Page.loadEventFired", {});
      }, 150);
      return {};
    },
  });
  assert.equal(loaded, true, "it waited for the load that came after the router's change");
});

test("a dialog that holds the navigation ends the wait at once, and the agent is told to answer it", async () => {
  const { summary, elapsed } = await navigation({
    script: (broker) => {
      broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
      return new Promise(() => {}); // Chrome answers Page.navigate only once the dialog is answered
    },
  });
  assert.match(summary, /The navigation is waiting for an answer to a dialog\.\nThe page opened a JavaScript beforeunload: "". Answer it with handle_dialog\./);
  assert.ok(elapsed < 2000);
});

test("a navigation command that fails after a dialog ended the wait does not become an unhandled rejection", async () => {
  const unhandled = [];
  const listener = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await navigation({
      script: (broker) => {
        broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
        // What the broker does when nobody answers the dialog for 30 seconds, sooner.
        return new Promise((resolve, reject) => setTimeout(() => reject(new Error("Chrome did not answer cdp.send within 30 seconds.")), 100));
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("accepting a beforeunload returns once the page the navigation goes on to has loaded", async () => {
  let loaded = false;
  const broker = createFakeBroker({
    cdp: {
      "Page.navigate": () => {
        broker.cdpEvent(5, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
        return new Promise(() => {});
      },
      "Page.handleJavaScriptDialog": ({ accept }) => {
        broker.cdpEvent(5, "Page.javascriptDialogClosed", { result: accept });
        if (accept) {
          // Later than a short settle would look.
          setTimeout(() => broker.cdpEvent(5, "Page.frameNavigated", frameNavigated("L2")), 400);
          setTimeout(() => {
            loaded = true;
            broker.cdpEvent(5, "Page.loadEventFired", {});
          }, 800);
        }
        return {};
      },
    },
  });
  const browser = new Browser(broker);
  await browser.claimTab(5);

  await browser.navigate(5, { url: "https://example.com/next" });
  let started = Date.now();
  assert.equal(await browser.handleDialog(5, { accept: false }), 'Dismissed the JavaScript beforeunload "".');
  assert.ok(Date.now() - started < 300, "staying on the page waits for nothing");

  await browser.navigate(5, { url: "https://example.com/next" });
  started = Date.now();
  assert.equal(await browser.handleDialog(5, { accept: true }), 'Accepted the JavaScript beforeunload "".');
  assert.equal(loaded, true, "it waited for the new page to load");
  assert.ok(Date.now() - started >= 700);
});
