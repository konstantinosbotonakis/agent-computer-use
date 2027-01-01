import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BrokerClient } from "./broker-client.mjs";
import { Browser, defaultGroupColor, GROUP_COLORS, parseSites } from "./browser.mjs";
import { linuxDesktopEnabled, registerLinuxDesktop } from "./linux-desktop.mjs";
import { Desktop } from "./desktop.mjs";
import { describeHost, hostTitle } from "./hosts.mjs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const DEFAULT_GROUP = process.env.AGENT_COMPUTER_USE_GROUP ?? "🤖 Agent task";
// How long ask_user waits for the user to answer.
const QUESTION_TIMEOUT_MS = 10 * 60 * 1000;

const tabId = z.number().int().describe("Tab id returned by tab_open or tabs_list.");
const ref = z.string().describe('Element reference from the latest snapshot, for example "e12".');

// A tool is left out when its variable is set to 0 or false, which the user does to take a
// power away from an agent that might be steered by a page it reads.
export function toolAllowed(variable, env = process.env) {
  return !["0", "false"].includes((env[variable] ?? "").trim().toLowerCase());
}

// Without evaluate, a javascript: address would be a way round it. Browsers ignore tabs and line
// breaks inside an address, and leading control characters and spaces.
export function isScriptUrl(url) {
  return /^javascript:/i.test(url.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+/, ""));
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function errorResult(error) {
  return { content: [{ type: "text", text: error.message }], isError: true };
}

export async function startMcpServer(session) {
  const evaluateAllowed = toolAllowed("AGENT_COMPUTER_USE_ALLOW_EVALUATE");
  const claimAllowed = toolAllowed("AGENT_COMPUTER_USE_ALLOW_CLAIM");
  const profileSwitchAllowed = toolAllowed("AGENT_COMPUTER_USE_ALLOW_PROFILE_SWITCH");
  const uploadAllowed = toolAllowed("AGENT_COMPUTER_USE_ALLOW_UPLOAD");
  const browser = new Browser(new BrokerClient({ switching: profileSwitchAllowed }), {
    virtualDisplay: Boolean(session),
    claim: claimAllowed,
    evaluate: evaluateAllowed,
    sites: parseSites(process.env.AGENT_COMPUTER_USE_SITES),
    removeExtensionFrames: toolAllowed("AGENT_COMPUTER_USE_REMOVE_EXTENSION_FRAMES"),
  });
  const server = new McpServer({ name: "agent-computer-use", version });
  const checkUrl = (url) => {
    if (url && !evaluateAllowed && isScriptUrl(url)) throw new Error("javascript: addresses are not allowed here, because evaluate is turned off.");
  };

  function tool(name, description, inputSchema, run) {
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        // Each tool call on a tab is counted, so the debugger is let go of only when none is under way.
        const result = typeof args?.tabId === "number" ? await browser.during(args.tabId, () => run(args)) : await run(args);
        return typeof result === "string" ? textResult(result) : result;
      } catch (error) {
        return errorResult(error);
      }
    });
  }

  tool(
    "tabs_list",
    "List every tab open in the user's Chrome with its id, title, URL and tab group, and whether you control it. Read-only.",
    {},
    async () => JSON.stringify((await browser.listTabs()).tabs, null, 2),
  );

  tool(
    "profiles_list",
    "List the browser profiles that are connected (Chrome, Brave, Edge and so on, each profile with the extension), with an id, the browser, the name the user gave the profile, the account email, when the user last used it and which one you are working in. You start in the profile the user used last, unless AGENT_COMPUTER_USE_PROFILE names another. Read-only.",
    {},
    async () =>
      JSON.stringify(
        // With switching turned off, the other profiles are not the agent's to know about.
        (await browser.listProfiles()).filter((host) => profileSwitchAllowed || host.inUse).map((host) => ({
          id: host.id,
          browser: host.browser || null,
          label: hostTitle(host) || null,
          profile: host.profile || null,
          lastFocusedAt: host.lastFocusedAt ? new Date(host.lastFocusedAt).toISOString() : null,
          inUse: host.inUse,
        })),
        null,
        2,
      ),
  );

  const profileText = z.string().trim().min(1).describe("Part of the browser name, the name the user gave the profile, the account email or an id from profiles_list. Not case sensitive.");
  if (profileSwitchAllowed) {
    tool(
      "profile_use",
      "Switch to another browser profile that profiles_list shows. From then on you open and control tabs there. Only do this when the user asked you to work in another profile or browser. Tab ids belong to one profile, so if you still control tabs in the current one this refuses, unless releaseTabs is true, which lets go of them (they stay open for the user).",
      { match: profileText, releaseTabs: z.boolean().optional().describe("Let go of the tabs you control in the current profile. They are not closed.") },
      async ({ match, releaseTabs }) => {
        const { host, switched, released } = await browser.useProfile(match, { releaseTabs });
        if (!switched) return `You are already working in ${describeHost(host)}.`;
        return `Now working in ${describeHost(host)}.${released ? ` You let go of ${released} tab(s) in the previous profile; they stay open there.` : ""}`;
      },
    );
  }

  tool(
    "tab_open",
    "Open a URL in a new background tab of the user's Chrome, inside a tab group named for your task. The user's focus, pointer and current tab are not touched. Use the same group title for every tab of one task. The group gets a colour that stays the same for that title, so the user can tell tasks apart. Returns the tab id that every other tool takes.",
    {
      url: z.string().describe("Address to open, for example https://example.com."),
      group: z.string().optional().describe(`Short emoji-prefixed task name for the tab group, for example "🔎 Check pricing page". Defaults to "${DEFAULT_GROUP}".`),
      color: z
        .enum(GROUP_COLORS)
        .optional()
        .describe("Colour for the tab group. Leave it out to get the colour chosen for this group title, and to keep the colour of a group that already exists."),
      ...(profileSwitchAllowed
        ? { profile: profileText.optional().describe("Switch to this browser profile first, exactly as profile_use does, then open the tab there. You stay in that profile afterwards.") }
        : {}),
    },
    async ({ url, group, color, profile }) => {
      checkUrl(url);
      if (profile) await browser.useProfile(profile);
      const title = group ?? DEFAULT_GROUP;
      return browser.openTab({ url, group: title, color, defaultColor: defaultGroupColor(title) });
    },
  );

  if (claimAllowed) {
    tool(
      "tab_claim",
      "Take control of a tab the user already has open. Only do this when the user asked you to work in that tab. The tab stays where it is.",
      { tabId },
      ({ tabId }) => browser.claimTab(tabId),
    );
  }

  tool("tab_close", "Close a tab you control. Close your tabs when the task is done unless the user wants them kept.", { tabId }, ({ tabId }) =>
    browser.closeTab(tabId),
  );

  tool(
    "navigate",
    "Load a URL in a tab you control, or go back, forward or reload. Waits for the page to load. If the page asks whether to leave it, this returns at once and says so. Answer with handle_dialog.",
    {
      tabId,
      url: z.string().optional().describe("Address to load."),
      action: z.enum(["back", "forward", "reload"]).optional().describe("Used when no url is given."),
    },
    ({ tabId, url, action }) => {
      if (!url && !action) throw new Error("Give either url or action.");
      checkUrl(url);
      return browser.navigate(tabId, { url, action });
    },
  );

  tool(
    "snapshot",
    "Read the page as an outline of headings, text, links and controls. Controls carry [ref=eN] references for click, type, hover, select_option and the other tools. Take a new snapshot after the page changes, because references from an older snapshot go stale. To look for one element, find is shorter.",
    { tabId },
    ({ tabId }) => browser.snapshot(tabId),
  );

  tool(
    "find",
    "Find elements by role, by name, or both, and get their [ref=eN] references, without reading the whole page. The name is what a snapshot shows: a control's label, placeholder or text, matched as part of it and regardless of case. Containers such as a dialog or a list go by the name the page gave them (aria-label). Controls get the references a snapshot gives them, so a snapshot's references keep working, and other matches get new ones, for page_text and screenshot.",
    {
      tabId,
      role: z.string().optional().describe('Role as a snapshot shows it, for example "button", "link", "textbox", "checkbox", "combobox", "heading" or "dialog".'),
      name: z.string().optional().describe('Part of the name, for example "save" or "email".'),
    },
    ({ tabId, role, name }) => {
      if (!role?.trim() && !name?.trim()) throw new Error("Give role, name or both.");
      return browser.find(tabId, { role, name });
    },
  );

  tool(
    "page_text",
    "Read the text the page shows, one block per line, without the outline's roles and references. Hidden text is left out. Pass a ref from the latest snapshot or find to read only that part of the page. The references stay valid.",
    { tabId, ref: ref.optional() },
    ({ tabId, ref }) => browser.pageText(tabId, { ref }),
  );

  tool(
    "click",
    "Click an element from the latest snapshot. The click goes straight to the page, so the user's pointer does not move.",
    {
      tabId,
      ref,
      button: z.enum(["left", "right", "middle"]).optional(),
      doubleClick: z.boolean().optional(),
    },
    ({ tabId, ...options }) => browser.click(tabId, options),
  );

  tool("hover", "Move the agent's pointer over an element, for menus and tooltips.", { tabId, ref }, ({ tabId, ref }) =>
    browser.hover(tabId, { ref }),
  );

  tool(
    "drag",
    "Drag one element onto another, for sortable lists, boards, sliders and drop zones. Both must fit in view together. The user's pointer does not move.",
    { tabId, from: ref.describe("Element to drag, from the latest snapshot or find."), to: ref.describe("Element to drop it on.") },
    ({ tabId, from, to }) => browser.drag(tabId, { from, to }),
  );

  tool(
    "type",
    "Focus a text field or editable element from the latest snapshot and type text into it.",
    {
      tabId,
      ref,
      text: z.string().describe("Text to type."),
      clear: z.boolean().optional().describe("Replace the existing value instead of adding to it."),
      submit: z.boolean().optional().describe("Press Enter afterwards."),
    },
    ({ tabId, ...options }) => browser.type(tabId, options),
  );

  tool(
    "press_key",
    'Press a key or shortcut in the focused element, for example "Enter", "Escape", "ArrowDown", "Tab" or "Meta+a".',
    { tabId, key: z.string() },
    ({ tabId, key }) => browser.pressKey(tabId, { key }),
  );

  tool(
    "select_option",
    "Choose options in a <select> element by value or visible label.",
    { tabId, ref, values: z.array(z.string()).min(1) },
    ({ tabId, ref, values }) => browser.selectOption(tabId, { ref, values }),
  );

  if (uploadAllowed) {
    tool(
      "upload_file",
      "Put local files in a file input, as if the user had chosen them in the file picker, which agents cannot use. ref can be the input, its label, or an element that contains it. Leave it out when the page has one file input.",
      {
        tabId,
        ref: ref.optional(),
        paths: z.array(z.string()).min(1).describe("Absolute paths of the files."),
      },
      ({ tabId, ref, paths }) => browser.uploadFile(tabId, { ref, paths }),
    );
  }

  tool(
    "scroll",
    "Scroll an element into view, or scroll the page by a number of screens (negative scrolls up).",
    { tabId, ref: ref.optional(), pages: z.number().optional().describe("Screens to scroll when no ref is given. Defaults to 1.") },
    ({ tabId, ref, pages }) => browser.scroll(tabId, { ref, pages }),
  );

  tool(
    "screenshot",
    "Capture the visible part of the page, the whole page, or one element, as an image.",
    {
      tabId,
      fullPage: z.boolean().optional(),
      ref: ref.optional().describe("Capture only this element, at full resolution, to look at it closely."),
      format: z.enum(["png", "jpeg"]).optional().describe("jpeg is smaller. Defaults to png, or to jpeg for fullPage. A full page is scaled down to at most 8000 pixels on its longest side."),
    },
    async ({ tabId, fullPage, ref, format }) => {
      if (ref && fullPage) throw new Error("Give ref or fullPage, not both.");
      const { data, mimeType } = await browser.screenshot(tabId, { fullPage, ref, format });
      return { content: [{ type: "image", data, mimeType }] };
    },
  );

  tool(
    "viewport",
    "Lay out the page in a tab you control as if its window had this size, to check responsive pages and phone layouts. The user's window does not change. It lasts until reset, also across navigations.",
    {
      tabId,
      width: z.number().int().min(100).max(10_000).optional().describe("Width in CSS pixels, for example 390 for a phone."),
      height: z.number().int().min(100).max(10_000).optional(),
      mobile: z.boolean().optional().describe("Lay out as a phone does, following the page's viewport meta tag."),
      reset: z.boolean().optional().describe("Go back to the window's own size."),
    },
    ({ tabId, width, height, mobile, reset }) => {
      if (reset) return browser.setViewport(tabId, {});
      if (!width || !height) throw new Error("Give width and height, or reset.");
      return browser.setViewport(tabId, { width, height, mobile });
    },
  );

  tool(
    "recording",
    "Record what happens in a tab you control as an animated PNG, for a demo or a bug report. Start, use the other tools, then stop. A frame is captured after each action. stop saves the file in the temporary folder and returns its path.",
    { tabId, action: z.enum(["start", "stop"]) },
    ({ tabId, action }) => browser.recording(tabId, { action }),
  );

  if (evaluateAllowed) {
    tool(
      "evaluate",
      "Run a JavaScript expression in the page and return its JSON value. Promises are awaited.",
      { tabId, expression: z.string() },
      ({ tabId, expression }) => browser.evaluate(tabId, { expression }),
    );
  }

  tool(
    "console_messages",
    "Console messages and uncaught errors logged since the agent attached to the tab.",
    { tabId, clear: z.boolean().optional().describe("Empty the list after reading it.") },
    ({ tabId, clear }) => browser.consoleMessages(tabId, { clear }),
  );

  tool(
    "network_requests",
    "Network requests made since the agent attached to the tab, with method, status and URL.",
    {
      tabId,
      filter: z.string().optional().describe("Only requests whose URL contains this text."),
      clear: z.boolean().optional(),
    },
    ({ tabId, filter, clear }) => browser.networkRequests(tabId, { filter, clear }),
  );

  tool(
    "downloads",
    "List the downloads that pages in a tab you control started while you controlled it: file name, state, size, and where the file was saved when it can be found in the Downloads folder.",
    { tabId, seconds: z.number().optional().describe("Wait up to this long, at most 60 seconds, for downloads still in progress to finish.") },
    ({ tabId, seconds }) => browser.downloads(tabId, { seconds }),
  );

  tool(
    "wait_for",
    "Wait until text appears or disappears on the page, for up to 15 seconds unless seconds, time or timeout says otherwise, or, with no text, for a number of seconds. Never longer than 30 seconds.",
    {
      tabId,
      text: z.string().optional(),
      textGone: z.string().optional(),
      seconds: z.number().optional().describe("Seconds to wait. With text or textGone, the most to wait for it."),
      time: z.number().optional().describe("The same as seconds."),
      timeout: z.number().optional().describe("Milliseconds, the most to wait for text or textGone."),
    },
    ({ tabId, text, textGone, seconds, time, timeout }) => {
      const limit = seconds ?? time ?? (timeout && timeout / 1000);
      if (!text && !textGone && !limit) throw new Error("Give text or textGone to wait for, or seconds (or time) to wait.");
      return browser.waitFor(tabId, { text, textGone, seconds: limit });
    },
  );

  tool(
    "handle_dialog",
    "Accept or dismiss an alert, confirm or prompt dialog that the page opened, or a beforeunload dialog that asks whether to leave the page. Accepting a beforeunload lets the navigation go on. Other tools refuse to run while a dialog is open.",
    { tabId, accept: z.boolean(), promptText: z.string().optional() },
    ({ tabId, accept, promptText }) => browser.handleDialog(tabId, { accept, promptText }),
  );

  tool(
    "ask_user",
    "Ask the user a question in your agent app and wait for the answer, for a choice or confirmation that only they can make. Never ask for passwords, codes or other secrets this way.",
    {
      question: z.string().min(1),
      choices: z.array(z.string()).min(2).optional().describe("Answers to choose from. Leave out for a free answer."),
    },
    async ({ question, choices }) => {
      if (!server.server.getClientCapabilities()?.elicitation) {
        throw new Error("This agent app cannot show questions from MCP servers. Ask the user in your reply instead.");
      }
      const answer = choices ? { type: "string", title: "Answer", enum: choices } : { type: "string", title: "Answer" };
      const { action, content } = await server.server.elicitInput(
        { message: question, requestedSchema: { type: "object", properties: { answer }, required: ["answer"] } },
        { timeout: QUESTION_TIMEOUT_MS },
      );
      if (action !== "accept") return `The user ${action === "decline" ? "declined to answer" : "closed the question without answering"}.`;
      return `The user answered: ${content.answer}`;
    },
  );

  if (process.platform === "darwin") registerDesktopTools(tool);
  if (process.platform === "linux" && linuxDesktopEnabled(session)) registerLinuxDesktop(tool, session);

  await server.connect(new StdioServerTransport());
}

// macOS apps, through the Accessibility API. Reading, actions, menus and set_value keep working
// while the screen is locked; typing, keys and screenshots need it unlocked.
function registerDesktopTools(tool) {
  const desktop = new Desktop();
  const app = z.string().describe('App name, bundle id or process id, for example "Finder", "com.apple.TextEdit" or "4123".');
  const desktopRef = z.string().describe('Element reference from the latest desktop_snapshot, copied whole from after "ref=", for example "w0.3.1~a1b2c3" or "m.2.0~d4e5f6". The part after ~ lets the helper notice that the element changed.');

  tool(
    "desktop_status",
    "Report whether the Mac's screen is locked, whether the agent has Accessibility and Screen Recording access, and whether keep-awake is on. Read-only.",
    {},
    () => desktop.status(),
  );

  tool(
    "desktop_keep_awake",
    "Turn keep-awake on or off. While on, the display and system do not sleep, so the screen does not lock on idle while the user is away. It lasts until turned off or the user logs out.",
    { on: z.boolean() },
    ({ on }) => desktop.keepAwake({ on }),
  );

  tool(
    "desktop_apps",
    "List the running Mac apps with name, bundle id, process id, whether each is in front or hidden, and their window titles. Read-only.",
    {},
    () => desktop.apps(),
  );

  tool(
    "desktop_open",
    "Open a Mac app, a file or a URL in the background, so the user's front app keeps focus. Give app, url or both (url can be a file path).",
    { app: app.optional(), url: z.string().optional().describe("URL or file path to open, in app when given.") },
    ({ app, url }) => {
      if (!app && !url) throw new Error("Give app, url or both.");
      return desktop.open({ app, url });
    },
  );

  tool(
    "desktop_focus",
    "Bring a Mac app to the front. Shortcuts and menu commands that act on the current selection, such as Cmd+A or Copy, only work in the front app. This changes the app the user sees, so use it only when needed.",
    { app },
    ({ app }) => desktop.focus({ app }),
  );

  tool(
    "desktop_snapshot",
    "Read a Mac app's windows as an outline of controls with their labels, values and actions. Each element carries a [ref=...] reference for desktop_action and desktop_set_value. Take a new snapshot after the app changes. Works while the screen is locked.",
    { app, menus: z.boolean().optional().describe("Also list the menu bar. desktop_menu is usually simpler.") },
    ({ app, menus }) => desktop.snapshot({ app, menus }),
  );

  tool(
    "desktop_action",
    'Perform an accessibility action on an element from the latest desktop_snapshot, for example "Press" (the default), "ShowMenu", "Increment", "Decrement", "Confirm" or "Raise". The user\'s pointer does not move. Works while the screen is locked.',
    { app, ref: desktopRef, action: z.string().optional() },
    ({ app, ref, action }) => desktop.action({ app, ref, action }),
  );

  tool(
    "desktop_set_value",
    "Replace the value of a text field or other editable element from the latest desktop_snapshot. Works while the screen is locked.",
    { app, ref: desktopRef, value: z.string() },
    ({ app, ref, value }) => desktop.setValue({ app, ref, value }),
  );

  tool(
    "desktop_menu",
    'Choose a menu bar command by its titles, for example ["File", "New Window"] or ["Format", "Font", "Bold"]. The menu does not open on screen. Works while the screen is locked.',
    { app, path: z.array(z.string()).min(1) },
    ({ app, path }) => desktop.menu({ app, path }),
  );

  tool(
    "desktop_type",
    "Type text into the focused element of a Mac app. The keystrokes go to that app only, so it does not need to be in front. Needs the screen unlocked; use desktop_set_value when it is locked.",
    { app, text: z.string() },
    ({ app, text }) => desktop.type({ app, text }),
  );

  tool(
    "desktop_press_key",
    'Press a key or shortcut in a Mac app, for example "Enter", "Escape", "Tab", "ArrowDown", "F5" or "Cmd+S". Goes to that app only. Needs the screen unlocked; use desktop_menu or desktop_action when it is locked.',
    { app, key: z.string() },
    ({ app, key }) => desktop.pressKey({ app, key }),
  );

  tool(
    "desktop_screenshot",
    "Capture the front window of a Mac app, or the whole screen when no app is given, as a PNG. Needs the screen unlocked.",
    { app: app.optional() },
    async ({ app }) => {
      const { data, mimeType } = await desktop.screenshot({ app });
      return { content: [{ type: "image", data, mimeType }] };
    },
  );
}
