import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeHost } from "./hosts.mjs";
import { animatedPng, pngHeader } from "./apng.mjs";
import { parseKeyCombo } from "./keys.mjs";

// The functions that read and use pages. The extension has its own copy, and runs it when it has
// site access and the two copies are the same file.
const PAGE_SCRIPTS = fs.readFileSync(new URL("../extension/page-scripts.js", import.meta.url), "utf8");
const PAGE_SCRIPTS_DIGEST = crypto.createHash("sha256").update(PAGE_SCRIPTS).digest("hex");
const SNAPSHOT_MAX_LENGTH = 40_000;
// find lists at most this many elements. The page script stops collecting there too.
const FIND_LIMIT = 50;
// A drag moves the pointer in this many steps, so a page that follows the pointer sees it move.
const DRAG_STEPS = 5;
// A recording keeps at most this many frames, and this many bytes of them, so a long one, or one of a
// very big viewport, does not fill the memory.
const MAX_RECORDING_FRAMES = 300;
const MAX_RECORDING_BYTES = 200_000_000;
// Files go to the page in parts of this many bytes, as base64, because one message to Chrome can
// carry at most a megabyte. All the files of one upload together may be this big.
const UPLOAD_PART_BYTES = 360_000;
const MAX_UPLOAD_BYTES = 25_000_000;
// The type a page sees for a file, by its extension. Pages often accept only some types.
const FILE_TYPES = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".xml": "application/xml",
  ".zip": "application/zip", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".mp4": "video/mp4",
};
const CONSOLE_LIMIT = 500;
// One console message is cut to this many characters, and no tool result that carries page data is
// longer than RESULT_LIMIT, so a chatty page or a big value cannot fill the agent's context.
const CONSOLE_MESSAGE_LIMIT = 2_000;
const RESULT_LIMIT = 40_000;
const NETWORK_LIMIT = 300;
const DOWNLOAD_LIMIT = 50;
const LOAD_TIMEOUT_MS = 30_000;
const ISOLATED_WORLD_NAME = "agent-computer-use";
// A full page screenshot is scaled down so that neither side is more than this many device pixels.
// Longer pages would make an image that is huge to send and too big for the agent to use.
const MAX_SCREENSHOT_SIDE = 8000;

// The colours Chrome offers for a tab group.
export const GROUP_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];

// The same group title always gets the same colour, so a task is easy to spot between runs.
// Grey is left out because it is what Chrome gives a group with no colour.
export function groupColor(title) {
  const colors = GROUP_COLORS.filter((color) => color !== "grey");
  return colors[crypto.createHash("sha256").update(title).digest()[0] % colors.length];
}

// AGENT_COMPUTER_USE_COLOR sets the colour of new groups for every task. Without it, the colour
// comes from the title.
export function defaultGroupColor(title, env = process.env) {
  const chosen = env.AGENT_COMPUTER_USE_COLOR?.trim().toLowerCase();
  if (!chosen) return groupColor(title);
  if (!GROUP_COLORS.includes(chosen)) {
    throw new Error(`AGENT_COMPUTER_USE_COLOR must be one of ${GROUP_COLORS.join(", ")}, not "${env.AGENT_COMPUTER_USE_COLOR}".`);
  }
  return chosen;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// AGENT_COMPUTER_USE_SITES lists the sites agents may use, such as "example.com, shop.test". A site
// includes its subdomains. Returns null, which allows every site, when the list is empty.
export function parseSites(text) {
  const sites = (text ?? "")
    .split(/[\s,]+/)
    .map((site) => site.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, ""))
    .filter(Boolean);
  return sites.length ? sites : null;
}

// about:blank, the page a new tab starts on, belongs to no site, so it stays allowed. data: pages do
// not: they can run scripts of any kind, such as one that sends a file it is given elsewhere.
export function siteAllowed(url, sites) {
  if (!sites) return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.href === "about:blank") return true;
  const host = parsed.hostname.toLowerCase();
  return sites.some((site) => host === site || host.endsWith("." + site));
}

// Tells the agent of a dialog the page opened, and how it can be answered. One that opened while the
// debugger was off, Chrome tells no debugger about, and so only the user can answer it.
function dialogNote({ type, message, userOnly }) {
  const answer = userOnly ? "It opened while the debugger was off, so only the user can answer it. Ask them to answer it in the tab." : "Answer it with handle_dialog.";
  return `The page opened a JavaScript ${type}: "${message}". ${answer}`;
}

function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}… [${text.length - limit} more characters]` : text;
}

const megabytes = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;

// Chrome does not say where it saved a download, so look in the Downloads folder, where it saves unless
// the user chose another folder. When the name was taken, Chrome adds " (1)", " (2)" and so on. Only a
// file that is the only one to fit, by its name, its time and its size, is named.
function findDownloadedFile({ file, startedAt, receivedBytes }) {
  const { name, ext } = path.parse(file);
  const names = [file, ...Array.from({ length: 9 }, (_, index) => `${name} (${index + 1})${ext}`)];
  const fits = names
    .map((candidate) => path.join(os.homedir(), "Downloads", candidate))
    .filter((candidate) => {
      const stat = fs.statSync(candidate, { throwIfNoEntry: false });
      return stat && stat.mtimeMs >= startedAt - 2000 && stat.size === receivedBytes;
    });
  return fits.length === 1 ? fits[0] : undefined;
}

function describeDownload(download) {
  const from = `From ${download.url.slice(0, 300)}`;
  if (download.state === "canceled") return `- ${download.file}: canceled. ${from}`;
  if (download.state === "inProgress") {
    return `- ${download.file}: downloading, ${megabytes(download.receivedBytes)}${download.totalBytes ? ` of ${megabytes(download.totalBytes)}` : ""}. ${from}`;
  }
  const found = findDownloadedFile(download);
  return `- ${download.file}: finished, ${megabytes(download.totalBytes || download.receivedBytes)}, ${found ? `saved as ${found}` : "in the folder Chrome saves downloads to"}. ${from}`;
}

// Lines for a tool result. When they are too long, the newest are kept and the rest are counted.
function limitLines(lines, limit, what) {
  let total = 0;
  let first = lines.length;
  while (first > 0 && total + lines[first - 1].length + 1 <= limit) total += lines[--first].length + 1;
  // A newest line that is longer than the limit on its own is cut, rather than leaving nothing.
  const tooLong = first === lines.length;
  if (tooLong) first = lines.length - 1;
  const kept = tooLong ? truncate(lines[first], limit) : lines.slice(first).join("\n");
  return first > 0 ? `[${first} older ${what} left out, to keep this under ${limit} characters.]\n${kept}` : kept;
}

function trimToLimit(list, limit) {
  if (list.length > limit) list.splice(0, list.length - limit);
}

function formatRemoteValue(remote) {
  if (remote.value !== undefined) return typeof remote.value === "string" ? remote.value : JSON.stringify(remote.value);
  return remote.description ?? remote.type;
}

// Thrown for a tab on a site outside AGENT_COMPUTER_USE_SITES.
class OffSiteError extends Error {}

// What a page logs, requests or downloads. A page outside AGENT_COMPUTER_USE_SITES gets none of it
// kept, so it cannot reach the agent once the tab is back on an allowed site.
const RECORDED_EVENTS = new Set(["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded", "Network.requestWillBeSent", "Page.downloadWillBegin"]);

// chrome.debugger passes DevTools errors on as JSON, such as {"code":-32000,"message":"..."}, and
// Chrome refuses the debugger on a page that shows another extension's frame. Both are put in
// words an agent can act on.
function chromeError(error, tabId) {
  let message = error.message;
  try {
    message = JSON.parse(message).message ?? message;
  } catch {
    // Not JSON, so it is plain text already.
  }
  if (/different extension/.test(message)) {
    message = `Chrome does not let Agent Computer Use control tab ${tabId} while the page shows a frame of another extension, such as a password manager's offer to save a login. The extension removes such frames itself when the user has given it site access in its popup. Otherwise, open the page again with tab_open. A new tab has the same cookies, so a login carries over. Close this tab with tab_close if you opened it.`;
  }
  // An extension older than this MCP server refuses the commands of tools it does not know yet.
  if (/^The DevTools command \S+ is not allowed\./.test(message)) {
    message += " The extension is older than this MCP server. Run the install command again (npx @csltd/agent-computer-use@latest install). The extension reloads itself afterwards, or reload it once at chrome://extensions if it is older than 0.3.0.";
  }
  return new Error(message);
}

// What the agent knows about one of its tabs. Events from Chrome keep it current.
class TabState {
  url = undefined; // the main frame's address, once known
  worldContextId = null;
  pageContext = null; // { id, url } of the main frame's own script context, where evaluate runs
  mainFrameId = null;
  loading = false;
  dialog = null;
  snapshotTaken = false;
  refsLostByReattach = false;
  pageScriptsWithoutDebugger = false; // whether the latest page script ran in the extension's world, which outlasts the debugger
  refsWithoutDebugger = false; // whether the latest snapshot's references are in the extension's world
  viewport = null; // the size set with viewport, applied again whenever the debugger attaches afresh
  dragData = null; // what Chrome handed over when it took over an HTML drag, during a drag
  recording = null; // { frames: [{ png, at }], missed }, from recording start until stop
  consoleMessages = [];
  networkRequests = new Map(); // request id -> summary
  downloads = new Map(); // download id -> { file, url, state, receivedBytes, totalBytes, startedAt }
  navigationWaits = new Set(); // navigations that a tool is waiting to see finish
  dialogWaits = new Set(); // page scripts that a dialog the page opens holds up
  uploads = Promise.resolve(); // the latest upload_file, which the next one waits for
}

// Tab-level browser actions for one agent, built on the native host bridge.
export class Browser {
  #broker;
  #tabs = new Map(); // tab id -> TabState
  #loadTimeoutMs;
  #hints;
  #owned = new Set(); // ids of the tabs this agent opened or claimed and still controls
  #stopped = new Map(); // tab id -> why the agent lost the tab, until it claims the tab again
  #sites; // the sites agents may use, or null for all
  #removeExtensionFrames;
  #virtualDisplay;
  #calls = new Map(); // tab id -> tool calls under way on it

  // claim and evaluate say whether the tab_claim and evaluate tools are on, so that what Browser tells
  // an agent never sends it to a tool it does not have. sites is the list from parseSites.
  // removeExtensionFrames lets the extension remove other extensions' frames that keep the debugger out.
  constructor(broker, { loadTimeoutMs = LOAD_TIMEOUT_MS, claim = true, evaluate = true, sites = null, removeExtensionFrames = true, virtualDisplay = false } = {}) {
    this.#broker = broker;
    this.#loadTimeoutMs = loadTimeoutMs;
    this.#hints = { claim, evaluate };
    this.#sites = sites;
    this.#removeExtensionFrames = removeExtensionFrames;
    this.#virtualDisplay = virtualDisplay;
    broker.onEvent((message) => this.#handleEvent(message));
  }

  #state(tabId) {
    if (!this.#tabs.has(tabId)) this.#tabs.set(tabId, new TabState());
    return this.#tabs.get(tabId);
  }

  #handleEvent({ event, params }) {
    if (event === "bridge.closed") {
      this.#tabs.clear();
      this.#owned.clear();
      this.#stopped.clear();
      return;
    }
    if (event === "tab.closed" || event === "tab.released") {
      this.#tabs.delete(params.tabId);
      this.#owned.delete(params.tabId);
      // Chrome never gives a closed tab's id to another tab, so the note stays true.
      if (event === "tab.closed") {
        this.#stopped.set(params.tabId, `Tab ${params.tabId} was closed, by the user or by the page. Open a new tab with tab_open.`);
      } else if (params.reason === "canceled_by_user") {
        // The user dismissed Chrome's debugging bar to stop the agent.
        this.#stopped.set(params.tabId, `The user stopped agent control of tab ${params.tabId} by dismissing Chrome's debugging bar. Ask the user before continuing.${this.#hints.claim ? " If they agree, take the tab back with tab_claim." : ""}`);
      } else if (params.reason === "stopped_in_page") {
        this.#stopped.set(params.tabId, `The user stopped agent control of tab ${params.tabId} with the Stop button on the page. Ask the user before continuing.${this.#hints.claim ? " If they agree, take the tab back with tab_claim." : ""}`);
      } else if (params.reason === "blocked_address") {
        this.#stopped.set(params.tabId, `Tab ${params.tabId} went to a page that agents may not control (a browser page or an extension's page), so it was released. Open a new tab instead.`);
      } else {
        this.#stopped.delete(params.tabId);
      }
      return;
    }
    const state = this.#tabs.get(params.tabId);
    if (!state) return;
    if (event === "tab.detached") {
      state.worldContextId = null;
    } else if (event === "tab.updated") {
      state.url = params.url;
    } else if (event === "tab.dialog") {
      // A dialog that the page opened while the debugger was off. A closing reported this way ends
      // only such a dialog, since the debugger's own events track the others.
      if (params.open) {
        state.dialog = this.#dialogFrom(params.url, { type: params.type, message: params.message, defaultPrompt: "", userOnly: true });
        for (const stopWaiting of state.dialogWaits) stopWaiting();
      } else if (state.dialog?.userOnly) {
        state.dialog = null;
      }
    } else if (event === "cdp.event") {
      this.#handleDevToolsEvent(state, params.method, params.params);
    }
  }

  #handleDevToolsEvent(state, method, params) {
    // A navigation's own request comes before Chrome says the main frame went, while the tab still
    // shows the page it leaves.
    const offSiteNavigation = method === "Network.requestWillBeSent" && params.type === "Document" && params.frameId === state.mainFrameId && !siteAllowed(params.request.url, this.#sites);
    if (RECORDED_EVENTS.has(method) && (!this.#onSite(state) || offSiteNavigation)) return;
    // Events from iframes carry their own frame id, and must not end a wait for the page.
    const isMainFrame = (frameId) => !state.mainFrameId || frameId === state.mainFrameId;
    switch (method) {
      case "Runtime.consoleAPICalled": {
        const frame = params.stackTrace?.callFrames?.[0];
        state.consoleMessages.push({
          level: params.type,
          text: truncate(params.args.map(formatRemoteValue).join(" "), CONSOLE_MESSAGE_LIMIT),
          location: frame ? `${frame.url}:${frame.lineNumber + 1}` : "",
        });
        break;
      }
      case "Runtime.exceptionThrown": {
        const details = params.exceptionDetails;
        state.consoleMessages.push({
          level: "error",
          text: truncate(details.exception?.description ?? details.text, CONSOLE_MESSAGE_LIMIT),
          location: details.url ? `${details.url}:${details.lineNumber + 1}` : "",
        });
        break;
      }
      case "Log.entryAdded":
        state.consoleMessages.push({ level: params.entry.level, text: truncate(params.entry.text, CONSOLE_MESSAGE_LIMIT), location: params.entry.url ?? "" });
        break;
      case "Network.requestWillBeSent":
        state.networkRequests.set(params.requestId, {
          method: params.request.method,
          url: params.request.url,
          type: params.type ?? "",
          status: "pending",
        });
        if (state.networkRequests.size > NETWORK_LIMIT) state.networkRequests.delete(state.networkRequests.keys().next().value);
        break;
      case "Network.responseReceived": {
        const request = state.networkRequests.get(params.requestId);
        if (request) request.status = String(params.response.status);
        break;
      }
      case "Network.loadingFailed": {
        const request = state.networkRequests.get(params.requestId);
        if (request) request.status = params.canceled ? "canceled" : `failed (${params.errorText})`;
        break;
      }
      case "Page.javascriptDialogOpening":
        state.dialog = this.#dialogFrom(params.url, { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt ?? "" });
        this.#navigationEvent(state, { dialog: true });
        for (const stopWaiting of state.dialogWaits) stopWaiting();
        break;
      case "Page.javascriptDialogClosed":
        state.dialog = null;
        break;
      case "Page.frameStartedLoading":
        if (isMainFrame(params.frameId)) state.loading = true;
        break;
      case "Page.frameStoppedLoading":
        if (isMainFrame(params.frameId)) {
          state.loading = false;
          this.#navigationEvent(state, { loaded: true });
        }
        break;
      case "Page.frameNavigated":
        if (!params.frame.parentId) {
          state.url = params.frame.url;
          state.mainFrameId = params.frame.id;
          state.worldContextId = null;
          // The new page's script context is reported after this, or was just before it, with the old
          // address. Either way the page has none known until the next one is reported.
          state.pageContext = null;
          // Pages restored from the back/forward cache do not fire a load event.
          this.#navigationEvent(state, { navigated: params.frame.loaderId, restored: params.type === "BackForwardCacheRestore" });
        }
        break;
      case "Runtime.executionContextsCleared":
        state.worldContextId = null;
        state.pageContext = null;
        break;
      case "Runtime.executionContextCreated":
        // Isolated worlds and frames have contexts of their own.
        if (params.context.auxData?.isDefault && params.context.auxData.frameId === state.mainFrameId) state.pageContext = { id: params.context.id, url: state.url };
        break;
      case "Page.loadEventFired":
        this.#navigationEvent(state, { loaded: true });
        break;
      case "Page.navigatedWithinDocument":
        if (isMainFrame(params.frameId)) {
          state.url = params.url;
          this.#navigationEvent(state, { sameDocument: true });
        }
        break;
      case "Input.dragIntercepted":
        state.dragData = params.data;
        break;
      case "Page.downloadWillBegin":
        state.downloads.set(params.guid, { file: params.suggestedFilename, url: params.url, state: "inProgress", receivedBytes: 0, totalBytes: 0, startedAt: Date.now() });
        if (state.downloads.size > DOWNLOAD_LIMIT) state.downloads.delete(state.downloads.keys().next().value);
        break;
      case "Page.downloadProgress": {
        const download = state.downloads.get(params.guid);
        if (download) Object.assign(download, { state: params.state, receivedBytes: params.receivedBytes, totalBytes: params.totalBytes });
        break;
      }
    }
    trimToLimit(state.consoleMessages, CONSOLE_LIMIT);
  }

  async cdp(tabId, method, params = {}, timeoutMs) {
    try {
      return await this.#broker.request("cdp.send", { tabId, method, params }, timeoutMs);
    } catch (error) {
      throw chromeError(error, tabId);
    }
  }

  // Attaches the debugger if needed and turns on the event streams this class relies on. Refuses a
  // tab on a site outside AGENT_COMPUTER_USE_SITES, unless anySite, for navigate, which leads back.
  // A tool that only reads the page leaves the debugger, and Chrome's debugging bar, off: the
  // extension runs its page scripts when it has site access, and #runInPage attaches when it does
  // not. A viewport lasts only while the debugger is attached, though. Tools whose page scripts
  // fire the page's own events (select_option, scroll, upload_file) attach, because the page's
  // handlers can open a dialog, which only the debugger reports and answers.
  async #ready(tabId, { allowDialog = false, anySite = false, readOnly = false } = {}) {
    if (this.#stopped.has(tabId)) throw new Error(this.#stopped.get(tabId));
    const state = this.#state(tabId);
    // Checked before the attach too, so a page known to be on another site gets no debugger, and no
    // frame removed, and after it, because a fresh attach learns where the tab is.
    if (!anySite) this.#requireSite(tabId, state);
    // A dialog that opened while the debugger was off holds the page up, and the debugger could
    // neither attach nor answer it.
    if (state.dialog?.userOnly) throw new Error(dialogNote(state.dialog));
    if (!readOnly || state.viewport) await this.#attach(tabId, state);
    if (!anySite) this.#requireSite(tabId, state);
    if (state.dialog && !allowDialog) throw new Error(dialogNote(state.dialog));
    return state;
  }

  async #attach(tabId, state) {
    const { fresh } = await this.#broker.request("tabs.attach", { tabId, removeExtensionFrames: this.#removeExtensionFrames, sites: this.#sites }).catch((error) => {
      throw chromeError(error, tabId);
    });
    if (!fresh) return;
    // Everything the page did while the debugger was off is unknown, and an isolated world it made,
    // with the snapshot's references, is gone. Runtime.enable and Log.enable replay what the page
    // logged earlier, so start the list again and let them fill it.
    state.worldContextId = null;
    state.pageContext = null;
    state.dialog = null;
    state.loading = false;
    state.consoleMessages = [];
    if (state.snapshotTaken && !state.refsWithoutDebugger) state.refsLostByReattach = true;
    await this.cdp(tabId, "Page.enable");
    const { frame } = (await this.cdp(tabId, "Page.getFrameTree")).frameTree;
    state.mainFrameId = frame.id;
    state.url = frame.url;
    await this.cdp(tabId, "Runtime.enable");
    await this.cdp(tabId, "Log.enable");
    // Only the list of requests is read, never what came back, so no response bodies are kept.
    await this.cdp(tabId, "Network.enable", { maxTotalBufferSize: 100_000, maxResourceBufferSize: 50_000 });
    // Lets background tabs behave as if focused, so focus and keyboard events work.
    await this.cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    // Chrome forgets a viewport size when the debugger detaches.
    if (state.viewport) await this.#applyViewport(tabId, state);
  }

  #requireSite(tabId, state) {
    if (this.#onSite(state)) return;
    throw new OffSiteError(`Tab ${tabId} shows ${state.url.slice(0, 200)}, which is not on one of the sites in AGENT_COMPUTER_USE_SITES (${this.#sites.join(", ")}). Navigate back to one of them, or close the tab.`);
  }

  // runOnSite answers { offSite } for a page on another site, where it did nothing.
  #refuseOffSite(tabId, value) {
    if (!value?.offSite) return;
    const state = this.#state(tabId);
    state.url = value.offSite;
    this.#requireSite(tabId, state);
  }

  // Runs one tool call on a tab. When the last call under way on the tab ends and nothing needs the
  // debugger until the next one, the extension is asked to detach it soon, which takes Chrome's
  // debugging bar away: the snapshot's references live outside it, and no viewport or recording
  // holds it. (The bar would come and go with the debugger, changing the size of the page between
  // the frames of a recording.) A call that is still under way, such as a long upload, may need it.
  async during(tabId, run) {
    this.#calls.set(tabId, (this.#calls.get(tabId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = this.#calls.get(tabId) - 1;
      if (left) this.#calls.set(tabId, left);
      else {
        this.#calls.delete(tabId);
        await this.#idle(tabId);
      }
    }
  }

  // The tool call answers only once the extension has the request, so that no request of a later tool
  // call can reach the extension first and have its time cut short.
  async #idle(tabId) {
    const state = this.#tabs.get(tabId);
    if (!state?.pageScriptsWithoutDebugger || state.viewport || state.recording) return;
    await this.#broker.request("tabs.idle", { tabId }).catch(() => {});
  }

  async #worldContext(tabId) {
    const state = this.#state(tabId);
    if (state.worldContextId) return state.worldContextId;
    const { frameTree } = await this.cdp(tabId, "Page.getFrameTree");
    state.mainFrameId = frameTree.frame.id;
    const { executionContextId } = await this.cdp(tabId, "Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: ISOLATED_WORLD_NAME,
    });
    state.worldContextId = executionContextId;
    return executionContextId;
  }

  // Runs one of the functions of extension/page-scripts.js, by name, through its runOnSite, which
  // does nothing in a page outside AGENT_COMPUTER_USE_SITES: through the extension when it can, and
  // otherwise in an isolated world that the debugger makes.
  async #runInPage(tabId, name, args = {}, timeoutMs) {
    const state = this.#state(tabId);
    // A dialog that the page opens, from an event the script fired say, holds the script up until it
    // is answered. The agent hears of the dialog at once, instead of after the time allowed. The wait
    // for it starts first, so that a dialog reported while the script is sent is not missed.
    let stopWaiting;
    const dialog = new Promise((resolve) => {
      stopWaiting = () => resolve({ dialog: state.dialog });
      state.dialogWaits.add(stopWaiting);
      // One reported already holds it up as well.
      if (state.dialog) stopWaiting();
    });
    const run = (async () => {
      const reply = await this.#runWithoutDebugger(tabId, name, args, timeoutMs);
      const value = reply.ran ? reply.value : await this.#runWithDebugger(tabId, state, name, args, timeoutMs);
      return { ran: Boolean(reply.ran), value };
    })();
    try {
      const outcome = await Promise.race([run, dialog]);
      if (outcome.dialog) {
        run.catch(() => {}); // it answers once the dialog is gone, and nobody waits for it then
        throw new Error(dialogNote(outcome.dialog));
      }
      state.pageScriptsWithoutDebugger = outcome.ran;
      if (outcome.value?.error) throw new Error(this.#withResetNote(tabId, outcome.value.error, outcome.ran));
      return outcome.value;
    } finally {
      state.dialogWaits.delete(stopWaiting);
    }
  }

  // The extension's answer: { ran: true, value, url }, or { ran: false, reason, url, status } when it
  // cannot run page scripts in the tab.
  async #runWithoutDebugger(tabId, name, args, timeoutMs) {
    const state = this.#state(tabId);
    const urlBefore = state.url;
    const call = { name, args, sites: this.#sites };
    const reply = await this.#broker.request("page.run", { tabId, name: "runOnSite", args: call, scripts: PAGE_SCRIPTS_DIGEST }, timeoutMs).catch((error) => {
      // An extension older than this MCP server has no page.run.
      if (/^Unknown operation/.test(error.message)) return { ran: false };
      throw chromeError(error, tabId);
    });
    if (!reply.ran) return reply;
    // The extension read the address before the script ran. One heard while it ran, such as where a
    // navigation the script set off went, is newer.
    if (state.url === urlBefore) state.url = reply.url;
    this.#refuseOffSite(tabId, reply.value);
    return reply;
  }

  async #runWithDebugger(tabId, state, name, args, timeoutMs) {
    await this.#attach(tabId, state);
    // The file only declares functions and sets globals, so it can run again in the same world.
    const expression = `${PAGE_SCRIPTS}\nglobalThis.agentComputerUsePage.runOnSite(${JSON.stringify({ name, args, sites: this.#sites })})`;
    for (let attempt = 1; ; attempt++) {
      const contextId = await this.#worldContext(tabId);
      try {
        const response = await this.cdp(
          tabId,
          "Runtime.evaluate",
          { expression, contextId, returnByValue: true, awaitPromise: true },
          timeoutMs,
        );
        if (response.exceptionDetails) {
          throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
        }
        this.#refuseOffSite(tabId, response.result.value);
        return response.result.value;
      } catch (error) {
        // The isolated world disappears when the page navigates; create a new one once.
        if (attempt === 1 && !(error instanceof OffSiteError) && /context/i.test(error.message)) {
          state.worldContextId = null;
          continue;
        }
        throw error;
      }
    }
  }

  // References live in one script world: the extension's, or an isolated world that the debugger
  // makes and a new attach replaces. Say why they are gone, so the agent does not think the page
  // changed under it. withoutDebugger says which world the failed call ran in.
  #withResetNote(tabId, message, withoutDebugger) {
    const state = this.#state(tabId);
    if (!state.snapshotTaken || !/Take a new snapshot/.test(message)) return message;
    if (state.refsWithoutDebugger !== withoutDebugger) {
      return `${message} That snapshot's references are in another script world: site access was turned ${withoutDebugger ? "on" : "off"} in the extension's popup since, or the page is one the extension cannot run scripts in.`;
    }
    if (!state.refsLostByReattach) return message;
    return `${message} The connection to this tab was reset since that snapshot (the debugger detached after a quiet spell, or was attached again), which clears every reference.`;
  }

  // Returns a note when the page was still loading at the deadline.
  async #waitForDocument(tabId, { leaveBlank }) {
    const deadline = Date.now() + this.#loadTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const reply = await this.#runWithoutDebugger(tabId, "documentState", {});
        // A new tab shows a blank page until its page arrives, and the extension cannot run scripts in
        // that, or in a page that has not started yet. Waiting is better than attaching the debugger.
        const opening = !reply.ran && reply.reason === "page" && (reply.status === "loading" || reply.url === "about:blank");
        if (!opening) {
          const { readyState, url } = reply.ran ? reply.value : await this.#runInPage(tabId, "documentState");
          if (readyState === "complete" && !(leaveBlank && url === "about:blank")) return "";
        }
      } catch (error) {
        // A page that redirects replaces its execution context while this waits. Ask again.
        if (error instanceof OffSiteError || !/context|navigated|destroyed|removed/i.test(error.message)) throw error;
      }
      await sleep(250);
    }
    return `The page was still loading after ${this.#loadTimeoutMs / 1000} seconds.`;
  }

  // A navigation is finished when the main frame has committed it and then loaded. Events arrive in
  // order, and can arrive before Page.navigate answers with its loader id, so each wait keeps the
  // events since it began and checks them against the loader id once that is known.
  #navigationEvent(state, event) {
    for (const wait of state.navigationWaits) {
      wait.events.push(event);
      this.#checkNavigationWait(state, wait);
    }
  }

  // expectedLoaderId is undefined when the navigation does not say which loader it will use, as
  // reload and history navigation do. Then any commit of the main frame will do.
  #checkNavigationWait(state, wait) {
    // A dialog holds the navigation until it is answered: a beforeunload ("Leave site?") before the
    // page is left, or an alert while the new page loads.
    if (wait.events.some((event) => event.dialog)) return this.#finishNavigationWait(state, wait, "dialog");
    if (wait.awaitingLoaderId) return;
    let committed = false;
    for (const event of wait.events) {
      const ours = event.navigated !== undefined && (wait.loaderId === undefined || event.navigated === wait.loaderId);
      if (ours && event.restored) return this.#finishNavigationWait(state, wait, "loaded");
      if (ours) committed = true;
      // Before the main frame has committed anything, a same-document change means history moved within
      // the page. After it, it is the new page's own script (a router, say) and the load is still to come.
      if (event.sameDocument && wait.loaderId === undefined && !committed) return this.#finishNavigationWait(state, wait, "loaded");
      if (event.loaded && committed) return this.#finishNavigationWait(state, wait, "loaded");
    }
  }

  #finishNavigationWait(state, wait, outcome) {
    clearTimeout(wait.timer);
    state.navigationWaits.delete(wait);
    wait.finish(outcome);
  }

  // startNavigation sends the navigation command and returns its result. Page.navigate answers
  // with a loader id when it starts a new document, and without one when it only changes the
  // address within the current document (a #fragment), which needs no waiting.
  //
  // Chrome does not answer Page.navigate while a beforeunload dialog is open, so a dialog, or the
  // time running out, can end the wait before the command answers. A late answer is then ignored.
  async #navigateAndWait(tabId, startNavigation, { newDocument = false } = {}) {
    const state = this.#state(tabId);
    const wait = { events: [], loaderId: undefined, awaitingLoaderId: newDocument, timer: null, finish: null };
    const finished = new Promise((resolve) => {
      wait.finish = resolve;
    });
    wait.timer = setTimeout(() => this.#finishNavigationWait(state, wait, "timeout"), this.#loadTimeoutMs);
    state.navigationWaits.add(wait);
    try {
      const first = await Promise.race([startNavigation().then((outcome) => ({ outcome })), finished.then((end) => ({ end }))]);
      if (first.end) return this.#navigationNote(first.end);
      const { outcome } = first;
      if (outcome?.errorText) throw new Error(`Navigation failed: ${outcome.errorText}`);
      if (newDocument) {
        if (!outcome?.loaderId) return "";
        wait.loaderId = outcome.loaderId;
        wait.awaitingLoaderId = false;
        this.#checkNavigationWait(state, wait);
      }
      return this.#navigationNote(await finished);
    } finally {
      clearTimeout(wait.timer);
      state.navigationWaits.delete(wait);
    }
  }

  #navigationNote(end) {
    if (end === "dialog") return "The navigation is waiting for an answer to a dialog.";
    return end === "timeout" ? `The page did not finish loading within ${this.#loadTimeoutMs / 1000} seconds.` : "";
  }

  // Gives a click or key press time to start a navigation, then waits for it to finish.
  async #settle(tabId) {
    await sleep(300);
    const state = this.#state(tabId);
    const deadline = Date.now() + 10_000;
    while (state.loading && Date.now() < deadline) await sleep(200);
  }

  // Describes the page after an action. A dialog the action opened blocks page scripts, so it
  // is reported instead. An action that led off the sites in AGENT_COMPUTER_USE_SITES gets only
  // the address it led to, so nothing of that page reaches the agent.
  async #summary(tabId, prefix) {
    const state = this.#state(tabId);
    const offSiteNote = () =>
      `${prefix}\nThe tab went to ${state.url.slice(0, 200)}, which is not on one of the sites in AGENT_COMPUTER_USE_SITES (${this.#sites.join(", ")}). Navigate back to one of them, or close the tab.`;
    if (!this.#onSite(state)) return offSiteNote();
    await this.#recordFrame(tabId, state);
    if (state.dialog) return `${prefix}\n${dialogNote(state.dialog)}`;
    try {
      const { title, url } = await this.#runInPage(tabId, "describePage", {}, 5_000);
      return `${prefix}\nPage: ${title}\nURL: ${url}`;
    } catch (error) {
      if (error instanceof OffSiteError) return offSiteNote();
      if (state.dialog) return `${prefix}\n${dialogNote(state.dialog)}`;
      throw error;
    }
  }

  listTabs() {
    return this.#broker.request("tabs.list");
  }

  listProfiles() {
    return this.#broker.listProfiles();
  }

  // Switches this agent to the profile that text names (see pickHost). Tab ids belong to one
  // profile, so the agent has to be done with its tabs there: close them, or pass releaseTabs to
  // let go of them, which leaves them open for the user.
  async useProfile(text, { releaseTabs = false } = {}) {
    const target = await this.#broker.resolveHost(text);
    const current = this.#broker.host;
    if (current?.socketPath === target.socketPath) return { host: target, switched: false, released: 0 };
    const released = this.#owned.size;
    if (released > 0 && !releaseTabs) {
      throw new Error(
        `You still control ${released} tab(s) in ${describeHost(current)} (tab ids ${[...this.#owned].join(", ")}). Close them with tab_close first, or switch with releaseTabs: true to let go of them. They stay open for the user.`,
      );
    }
    await this.#broker.switchTo(target);
    // Connecting now reports a host that has just gone away here, not on the next tool call.
    await this.#broker.request("ping");
    return { host: target, switched: true, released };
  }

  // color repaints the group when it already exists. defaultColor only colours a new group.
  async openTab({ url, group, color, defaultColor }) {
    if (!siteAllowed(url || "about:blank", this.#sites)) throw new Error(this.#notASite(url));
    const { tabId } = await this.#broker.request("tabs.open", { url, group, color, defaultColor });
    this.#owned.add(tabId);
    try {
      await this.#ready(tabId, { readOnly: true });
      const note = url && url !== "about:blank" ? await this.#waitForDocument(tabId, { leaveBlank: true }) : "";
      return await this.#summary(tabId, `Opened tab ${tabId} in the background, in the tab group "${group}".${note ? ` ${note}` : ""}`);
    } catch (error) {
      // The tab exists, so the agent needs its id to carry on or to close it.
      throw new Error(`Opened tab ${tabId} in the background, in the tab group "${group}", but then: ${error.message} The tab is still open. Use tab_close if you do not need it.`);
    }
  }

  async claimTab(tabId) {
    await this.#broker.request("tabs.claim", { tabId });
    // Claiming is how the user lets the agent carry on after stopping it, so start afresh.
    this.#stopped.delete(tabId);
    this.#tabs.delete(tabId);
    this.#owned.add(tabId);
    await this.#ready(tabId, { readOnly: true });
    return this.#summary(tabId, `You now control tab ${tabId}. It stays in its current group and position.`);
  }

  async closeTab(tabId) {
    await this.#broker.request("tabs.close", { tabId });
    this.#tabs.delete(tabId);
    this.#owned.delete(tabId);
    return `Closed tab ${tabId}.`;
  }

  async navigate(tabId, { url, action }) {
    if (url && !siteAllowed(url, this.#sites)) throw new Error(this.#notASite(url));
    // Going to an allowed address, or back or forward to one, may leave a page on another site. A
    // reload stays where it is, so it may not.
    await this.#ready(tabId, { anySite: action !== "reload" });
    let note;
    if (url) {
      note = await this.#navigateAndWait(tabId, () => this.cdp(tabId, "Page.navigate", { url }), { newDocument: true });
    } else if (action === "reload") {
      note = await this.#navigateAndWait(tabId, () => this.cdp(tabId, "Page.reload"));
    } else {
      const { currentIndex, entries } = await this.cdp(tabId, "Page.getNavigationHistory");
      const entry = entries[currentIndex + (action === "back" ? -1 : 1)];
      if (!entry) throw new Error(`There is no page to go ${action} to.`);
      if (!siteAllowed(entry.url, this.#sites)) throw new Error(this.#notASite(entry.url));
      note = await this.#navigateAndWait(tabId, () => this.cdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id }));
    }
    return this.#summary(tabId, note || "Navigation finished.");
  }

  #notASite(url) {
    return `${url.slice(0, 200)} is not on one of the sites in AGENT_COMPUTER_USE_SITES (${this.#sites.join(", ")}).`;
  }

  // Whether the tab's page, once known, is on one of the sites agents may use.
  #onSite(state) {
    return state.url === undefined || siteAllowed(state.url, this.#sites);
  }

  // A dialog as the agent learns of it: without its text when the page that opened it, at url, is not
  // on one of the sites in AGENT_COMPUTER_USE_SITES.
  #dialogFrom(url, dialog) {
    if (siteAllowed(url, this.#sites)) return dialog;
    return { ...dialog, message: "[left out: the page that opened it is not on one of the sites in AGENT_COMPUTER_USE_SITES]", defaultPrompt: "" };
  }

  async snapshot(tabId) {
    await this.#ready(tabId, { readOnly: true });
    const { text, truncated } = await this.#runInPage(tabId, "snapshotPage", { maxLength: SNAPSHOT_MAX_LENGTH });
    const state = this.#state(tabId);
    state.snapshotTaken = true;
    state.refsLostByReattach = false;
    state.refsWithoutDebugger = state.pageScriptsWithoutDebugger;
    if (!truncated) return text;
    return `${text}\n[Snapshot truncated at ${SNAPSHOT_MAX_LENGTH} characters. Use find to look for an element, ${this.#hints.evaluate ? "page_text or evaluate" : "page_text"} to read the rest, or scroll.]`;
  }

  // The elements whose role is role and whose name contains name, with references for the tools.
  async find(tabId, { role, name }) {
    await this.#ready(tabId, { readOnly: true });
    const query = { role: role?.trim().toLowerCase() || undefined, name: name?.trim().toLowerCase() || undefined };
    const { matches, total } = await this.#runInPage(tabId, "snapshotPage", { maxLength: Number.MAX_SAFE_INTEGER, find: query });
    const state = this.#state(tabId);
    state.snapshotTaken = true;
    state.refsLostByReattach = false;
    state.refsWithoutDebugger = state.pageScriptsWithoutDebugger;
    const asked = [query.role && `role ${query.role}`, query.name && `a name containing "${query.name}"`].filter(Boolean).join(" and ");
    if (!total) return `Nothing on the page has ${asked}. Take a snapshot to see what there is.`;
    const head =
      total > FIND_LIMIT
        ? `${total} elements have ${asked}. These are the first ${FIND_LIMIT}. Search more narrowly to see the others.`
        : `${total} ${total === 1 ? "element has" : "elements have"} ${asked}:`;
    return [head, ...matches.slice(0, FIND_LIMIT)].join("\n");
  }

  // The text the page shows, or the part of it that ref stands for, one block per line.
  async pageText(tabId, { ref }) {
    await this.#ready(tabId, { readOnly: true });
    const { text, truncated } = await this.#runInPage(tabId, "snapshotPage", { maxLength: RESULT_LIMIT, read: { ref } });
    if (truncated) return `${text}\n[Text cut at ${RESULT_LIMIT} characters. Pass the ref of one part of the page to read only that part.]`;
    return text || "The page shows no text.";
  }

  async #mouseAt(tabId, ref, events) {
    const { x, y } = await this.#runInPage(tabId, "locateElement", { ref });
    for (const event of events) await this.cdp(tabId, "Input.dispatchMouseEvent", { x, y, ...event });
  }

  async click(tabId, { ref, button = "left", doubleClick = false }) {
    await this.#ready(tabId);
    const clickCount = doubleClick ? 2 : 1;
    await this.#mouseAt(tabId, ref, [
      { type: "mouseMoved" },
      { type: "mousePressed", button, clickCount },
      { type: "mouseReleased", button, clickCount },
    ]);
    await this.#settle(tabId);
    return this.#summary(tabId, `Clicked ${ref}.`);
  }

  async hover(tabId, { ref }) {
    const state = await this.#ready(tabId);
    await this.#mouseAt(tabId, ref, [{ type: "mouseMoved" }]);
    await this.#recordFrame(tabId, state);
    return `Moved the agent's pointer over ${ref}. The user's own pointer did not move.`;
  }

  async #pressKey(tabId, key) {
    const { keyDown, keyUp } = parseKeyCombo(key);
    await this.cdp(tabId, "Input.dispatchKeyEvent", keyDown);
    await this.cdp(tabId, "Input.dispatchKeyEvent", keyUp);
  }

  async type(tabId, { ref, text, clear = false, submit = false }) {
    await this.#ready(tabId);
    await this.#runInPage(tabId, "focusElement", { ref, clear });
    if (text) await this.cdp(tabId, "Input.insertText", { text });
    else if (clear) await this.#pressKey(tabId, "Backspace");
    if (submit) {
      await this.#pressKey(tabId, "Enter");
      await this.#settle(tabId);
    }
    return this.#summary(tabId, `Typed into ${ref}${submit ? " and pressed Enter" : ""}.`);
  }

  async pressKey(tabId, { key }) {
    await this.#ready(tabId);
    await this.#pressKey(tabId, key);
    await this.#settle(tabId);
    return this.#summary(tabId, `Pressed ${key}.`);
  }

  async selectOption(tabId, { ref, values }) {
    const state = await this.#ready(tabId);
    const { selected } = await this.#runInPage(tabId, "selectOptions", { ref, values });
    await this.#recordFrame(tabId, state);
    return `Selected ${selected.map((label) => `"${label}"`).join(", ")} in ${ref}.`;
  }

  async scroll(tabId, { ref, pages = 1 }) {
    const state = await this.#ready(tabId);
    if (ref) {
      await this.#runInPage(tabId, "revealElement", { ref });
      await this.#recordFrame(tabId, state);
      return `Scrolled ${ref} into view.`;
    }
    const { viewportHeight } = await this.#runInPage(tabId, "scrollPage", { pixels: 0 });
    const position = await this.#runInPage(tabId, "scrollPage", { pixels: Math.round(pages * viewportHeight * 0.9) });
    await this.#recordFrame(tabId, state);
    return `Scrolled to ${position.scrollY} of ${position.pageHeight} pixels (viewport ${position.viewportHeight}).`;
  }

  // On virtual X11 displays Chromium can hold a frame until another read asks for a paint.
  // Request at most two further frames while the first is outstanding. Never activate the tab.
  async #capture(tabId, options) {
    const capture = () => this.cdp(tabId, "Page.captureScreenshot", options, 20_000);
    const first = capture();
    if (!this.#virtualDisplay) return first;
    const pending = [first];
    for (const ms of [500, 2500]) {
      let timer;
      try {
        const elapsed = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
        const result = await Promise.race([...pending, elapsed]);
        if (result) return result;
      } finally {
        clearTimeout(timer);
      }
      this.#requireSite(tabId, this.#state(tabId));
      pending.push(capture());
    }
    return Promise.race(pending);
  }

  // A full page screenshot is a jpeg unless png is asked for, because a long page is far smaller as a jpeg.
  async screenshot(tabId, { fullPage = false, format = fullPage ? "jpeg" : "png", ref }) {
    await this.#ready(tabId);
    const options = { format, captureBeyondViewport: fullPage };
    if (format === "jpeg") options.quality = 80;
    if (ref) {
      // The element alone, at full resolution. The box is in CSS pixels of the whole page.
      const box = await this.#runInPage(tabId, "elementBox", { ref });
      options.captureBeyondViewport = true;
      options.clip = { ...box, scale: 1 };
    } else if (fullPage) {
      const { cssContentSize } = await this.cdp(tabId, "Page.getLayoutMetrics");
      const { ratio } = await this.#runInPage(tabId, "deviceScale");
      const longestSide = Math.max(cssContentSize.width, cssContentSize.height) * ratio;
      const scale = Math.min(1, MAX_SCREENSHOT_SIDE / longestSide);
      options.clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale };
    }
    const { data } = await this.#capture(tabId, options);
    // The tab may have gone to another site while the picture was taken.
    this.#requireSite(tabId, this.#state(tabId));
    return { data, mimeType: `image/${format}` };
  }

  // Lays the page out as if the window had this size, or the window's own size again without one.
  async setViewport(tabId, { width, height, mobile = false }) {
    const state = await this.#ready(tabId);
    state.viewport = width && height ? { width, height, mobile, deviceScaleFactor: 0 } : null;
    await this.#applyViewport(tabId, state);
    const done = state.viewport
      ? `Tab ${tabId} lays out pages at ${width}×${height}${mobile ? " as a phone" : ""} now, until you reset it. The user's window did not change.`
      : `Tab ${tabId} lays out pages at its window's size again.`;
    return this.#summary(tabId, done);
  }

  #applyViewport(tabId, state) {
    if (state.viewport) return this.cdp(tabId, "Emulation.setDeviceMetricsOverride", state.viewport);
    return this.cdp(tabId, "Emulation.clearDeviceMetricsOverride");
  }

  // Presses on one element, moves to another and lets go. Chrome hands an HTML drag (draggable
  // elements, file drops) over to the debugger instead of running it, so that one is finished with
  // drag events. A page that follows the pointer itself gets the mouse moves and the release.
  async drag(tabId, { from, to }) {
    const state = await this.#ready(tabId);
    const start = await this.#runInPage(tabId, "locateElement", { ref: from });
    const end = await this.#runInPage(tabId, "locateElement", { ref: to, scroll: false });
    const mouse = (type, { x, y }, extra = {}) => this.cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });
    state.dragData = null;
    await this.cdp(tabId, "Input.setInterceptDrags", { enabled: true });
    try {
      await mouse("mouseMoved", start, { button: "none" });
      await mouse("mousePressed", start, { buttons: 1, clickCount: 1 });
      for (let step = 1; step <= DRAG_STEPS; step++) {
        const at = { x: start.x + ((end.x - start.x) * step) / DRAG_STEPS, y: start.y + ((end.y - start.y) * step) / DRAG_STEPS };
        await mouse("mouseMoved", at, { buttons: 1 });
      }
      // The handed-over drag arrives as an event.
      await sleep(100);
      if (state.dragData) {
        // The extension has left out what would not fit in one message back to Chrome.
        const data = state.dragData;
        try {
          for (const type of ["dragEnter", "dragOver", "drop"]) await this.cdp(tabId, "Input.dispatchDragEvent", { type, x: end.x, y: end.y, data });
        } catch (error) {
          // The page would go on waiting for the drop.
          await this.cdp(tabId, "Input.dispatchDragEvent", { type: "dragCancel", x: end.x, y: end.y, data: { items: [], dragOperationsMask: data.dragOperationsMask } }).catch(() => {});
          throw error;
        }
      } else {
        await mouse("mouseReleased", end, { buttons: 0, clickCount: 1 });
      }
    } finally {
      state.dragData = null;
      await this.cdp(tabId, "Input.setInterceptDrags", { enabled: false });
    }
    await this.#settle(tabId);
    return this.#summary(tabId, `Dragged ${from} to ${to}.`);
  }

  // Puts local files in a file input, as if the user had chosen them in the file picker. The files are
  // read here and built in the page, because Chrome only lets an extension's debugger hand a page
  // local files when the user has allowed the extension access to file URLs.
  async uploadFile(tabId, { ref, paths }) {
    let total = 0;
    for (const file of paths) {
      if (!path.isAbsolute(file)) throw new Error(`${file} is not an absolute path. Give the full path of each file.`);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) throw new Error(`There is no file at ${file}.`);
      total += stat.size;
    }
    if (total > MAX_UPLOAD_BYTES) throw new Error(`The files come to ${megabytes(total)}, more than the ${megabytes(MAX_UPLOAD_BYTES)} one upload can take.`);
    // Two uploads at once would share the page's note of the chosen input and of the parts received
    // so far, so they take turns.
    const state = this.#state(tabId);
    const upload = state.uploads.then(() => this.#upload(tabId, { ref, paths }));
    state.uploads = upload.catch(() => {});
    return upload;
  }

  async #upload(tabId, { ref, paths }) {
    await this.#ready(tabId);
    await this.#runInPage(tabId, "chooseFileInput", { ref, count: paths.length });
    for (const file of paths) {
      const bytes = fs.readFileSync(file);
      const name = path.basename(file);
      const type = FILE_TYPES[path.extname(file).toLowerCase()] ?? "";
      // An empty file still needs its one, last, part.
      for (let start = 0; start === 0 || start < bytes.length; start += UPLOAD_PART_BYTES) {
        const data = bytes.subarray(start, start + UPLOAD_PART_BYTES).toString("base64");
        await this.#runInPage(tabId, "receiveFilePart", { data, name, type, last: start + UPLOAD_PART_BYTES >= bytes.length });
      }
    }
    await this.#runInPage(tabId, "putChosenFiles");
    return this.#summary(tabId, `Chose ${paths.map((file) => path.basename(file)).join(", ")} in the file input${ref ? ` of ${ref}` : ""}.`);
  }

  // The downloads that pages in the tab started while the agent controlled it. With seconds, waits
  // up to that long (at most 60) for the ones still in progress.
  async downloads(tabId, { seconds = 0 }) {
    const state = await this.#ready(tabId, { allowDialog: true });
    const deadline = Date.now() + Math.min(seconds, 60) * 1000;
    const inProgress = () => [...state.downloads.values()].some((download) => download.state === "inProgress");
    while (inProgress() && Date.now() < deadline) await sleep(250);
    if (!state.downloads.size) return "Pages in this tab have started no downloads while you controlled it.";
    return limitLines([...state.downloads.values()].map(describeDownload), RESULT_LIMIT, "downloads");
  }

  // From start to stop, a frame is captured after each action, and stop saves them as an animated
  // PNG in the temporary folder. Each frame shows for as long as the page did, from half a second
  // to three, and the last one for two.
  async recording(tabId, { action }) {
    const state = await this.#ready(tabId);
    if (action === "start") {
      state.recording = { frames: [], bytes: 0, missed: 0 };
      await this.#recordFrame(tabId, state);
      return `Recording tab ${tabId}. A frame is captured after each action, until recording stop.`;
    }
    if (!state.recording) throw new Error(`Tab ${tabId} is not being recorded. Start with action "start".`);
    await this.#recordFrame(tabId, state);
    const { frames, missed } = state.recording;
    state.recording = null;
    if (!frames.length) throw new Error("No frame could be captured, so there is nothing to save.");
    const delays = frames.map((frame, index) => (index + 1 < frames.length ? Math.min(3000, Math.max(500, frames[index + 1].at - frame.at)) : 2000));
    // A folder of its own, made with a random name and for this user only, so nobody else can put a
    // file or a link where the recording goes.
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "agent-computer-use-"));
    const file = path.join(folder, `tab-${tabId}-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    fs.writeFileSync(file, animatedPng(frames.map(({ png }, index) => ({ png, delayMs: delays[index] }))), { flag: "wx", mode: 0o600 });
    const note = missed
      ? ` ${missed} frames were left out: the page was a different size, a dialog was open, the tab was on a site outside AGENT_COMPUTER_USE_SITES, or the recording was full (${MAX_RECORDING_FRAMES} frames or ${megabytes(MAX_RECORDING_BYTES)}).`
      : "";
    return `Saved ${frames.length} frames as an animated PNG at ${file}. Browsers and image viewers play it like a GIF.${note}`;
  }

  // A frame that cannot be taken is counted and left out. It never fails the action it follows.
  async #recordFrame(tabId, state) {
    const recording = state.recording;
    if (!recording) return;
    if (state.dialog || !this.#onSite(state) || recording.frames.length >= MAX_RECORDING_FRAMES) {
      recording.missed++;
      return;
    }
    try {
      const png = Buffer.from((await this.#capture(tabId, { format: "png" })).data, "base64");
      if (!this.#onSite(state)) throw new Error("another site");
      if (recording.frames.length && !pngHeader(png).equals(pngHeader(recording.frames[0].png))) throw new Error("another size");
      if (recording.bytes + png.length > MAX_RECORDING_BYTES) throw new Error("full");
      recording.frames.push({ png, at: Date.now() });
      recording.bytes += png.length;
    } catch {
      recording.missed++;
    }
  }

  async evaluate(tabId, { expression }) {
    const state = await this.#ready(tabId);
    // With AGENT_COMPUTER_USE_SITES, the expression runs in the script context of the page that was
    // checked. A tab that has gone to another page since has a new context, and Chrome refuses the old.
    const contextId = this.#sites ? this.#checkedPageContext(tabId, state) : undefined;
    const response = await this.cdp(tabId, "Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      timeout: 10_000,
    }).catch((error) => {
      if (contextId && /Cannot find context/i.test(error.message)) throw new Error(`Tab ${tabId} went to another page as the expression was sent, so it did not run. Try again.`);
      throw error;
    });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    }
    const { result } = response;
    if (result.type === "undefined") return "undefined";
    const text = result.value !== undefined ? JSON.stringify(result.value, null, 2) : (result.description ?? result.type);
    return text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT)}\n[The result was ${text.length} characters, and is cut at ${RESULT_LIMIT}. Return less, for example a slice, a count or only the fields you need.]` : text;
  }

  #checkedPageContext(tabId, state) {
    if (!state.pageContext) {
      throw new Error(`Tab ${tabId} has not said yet which script context is its page's, so evaluate cannot be kept to the sites in AGENT_COMPUTER_USE_SITES. Try again in a moment. If this goes on, the extension is older than this MCP server: run the install command again.`);
    }
    this.#requireSite(tabId, { url: state.pageContext.url });
    return state.pageContext.id;
  }

  async consoleMessages(tabId, { clear = false }) {
    const state = await this.#ready(tabId, { allowDialog: true });
    const lines = state.consoleMessages.map((message) => `[${message.level}] ${message.text}${message.location ? ` (${message.location})` : ""}`);
    if (clear) state.consoleMessages = [];
    return lines.length ? limitLines(lines, RESULT_LIMIT, "messages") : "No console messages since the agent attached to this tab.";
  }

  async networkRequests(tabId, { filter, clear = false }) {
    const state = await this.#ready(tabId, { allowDialog: true });
    const lines = [...state.networkRequests.values()]
      .filter((request) => !filter || request.url.includes(filter))
      .map((request) => `${request.method} ${request.status} ${request.url}${request.type ? ` (${request.type})` : ""}`);
    if (clear) state.networkRequests.clear();
    return lines.length ? limitLines(lines, RESULT_LIMIT, "requests") : "No matching network requests since the agent attached to this tab.";
  }

  // Without text or textGone, waits seconds. With them, waits until one is true, for at most
  // seconds, 15 unless given. Never longer than 30 seconds.
  async waitFor(tabId, { text, textGone, seconds }) {
    await this.#ready(tabId, { readOnly: true });
    const limit = Math.min(seconds ?? 15, 30);
    if (!text && !textGone) {
      await sleep(limit * 1000);
      return `Waited ${limit} seconds.`;
    }
    const deadline = Date.now() + limit * 1000;
    while (Date.now() < deadline) {
      const { hasText, hasTextGone } = await this.#runInPage(tabId, "pageHasText", { text, textGone });
      if (text && hasText) return `"${text}" is on the page.`;
      if (textGone && !hasTextGone) return `"${textGone}" is no longer on the page.`;
      await sleep(300);
    }
    throw new Error(`Timed out after ${limit} seconds waiting for ${text ? `"${text}" to appear` : `"${textGone}" to disappear`}.`);
  }

  async handleDialog(tabId, { accept, promptText }) {
    const state = await this.#ready(tabId, { allowDialog: true });
    if (!state.dialog) return "No dialog is open.";
    const { type, message } = state.dialog;
    const answer = async () => {
      const result = await this.cdp(tabId, "Page.handleJavaScriptDialog", { accept, promptText });
      state.dialog = null;
      return result;
    };
    let note = "";
    try {
      if (type === "beforeunload" && accept) {
        // Leaving lets the navigation that the dialog held go on. The wait starts before the
        // answer is sent, so it sees every event of the page it leads to.
        note = await this.#navigateAndWait(tabId, answer);
      } else {
        await answer();
      }
    } catch (error) {
      // The page closed it first, or the debugger missed the closing event.
      if (!/no dialog/i.test(error.message)) throw error;
      state.dialog = null;
      return "No dialog is open.";
    }
    return `${accept ? "Accepted" : "Dismissed"} the JavaScript ${type} "${message}".${note ? ` ${note}` : ""}`;
  }
}
