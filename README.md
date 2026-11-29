<p align="center"><img src="extension/icons/icon-512.png" width="96" height="96" alt=""></p>

# Agent Computer Use

[npm](https://www.npmjs.com/package/@csltd/agent-computer-use) · [Privacy policy](PRIVACY.md) · [Chrome Web Store submission](docs/chrome-web-store.md) · [Issues](https://github.com/konstantinosbotonakis/agent-computer-use/issues)

Agent Computer Use lets local coding agents (Codex, Claude Code, Gemini CLI, Cursor, OpenCode, Copilot CLI and any other MCP client) work in your real Chrome while you keep using it. Each agent opens its own background tabs, grouped per task, and acts on them with its own pointer and keyboard. Your pointer, focus and current tab are not touched.

It works through a Chrome extension. Chrome's remote debugging stays off, so there is no "Allow remote debugging?" dialog and no permanent "Chrome is being controlled by automated test software" bar.

![Agents work in their own tab groups while you keep working in yours](store/images/screenshot-1-tab-groups.png)

## Install

You need macOS, Linux or Windows 10 or later, Chrome, Chromium, Brave or Edge 116 or later, and Node.js 20 or later. The browser tools work on all three systems. The [Mac app tools](#mac-apps-macos) are macOS-only.

```sh
npx @csltd/agent-computer-use install
```

`install` registers the native host for every Chromium-based browser it finds and copies the host and the extension to `~/.agent-computer-use`, so nothing depends on the npx cache.

On Windows, run the same command in PowerShell or Command Prompt. `~` is your user folder, so the files go to `%USERPROFILE%\.agent-computer-use`. `install` finds browsers by their `%LOCALAPPDATA%` profile folders, writes the host manifest to `%USERPROFILE%\.agent-computer-use`, and points each browser's `HKEY_CURRENT_USER\Software\...\NativeMessagingHosts\com.agentcomputeruse.host` registry key at it. No administrator rights are needed.

Run `install` from a regular terminal (PowerShell, Command Prompt or Windows Terminal), not from a terminal or agent running inside a packaged Microsoft Store or MSIX app such as the Claude desktop app. Windows redirects registry writes from packaged apps to a private copy, so the browser never sees the registration, while `doctor` run from inside that app still reports it as registered. If `install` already ran from such an app, run it again from a regular terminal.

The launcher it writes names Node by a path that survives upgrades, such as `/opt/homebrew/bin/node`, not the version-specific folder Homebrew installs into (`/opt/homebrew/Cellar/node/<version>/bin/node`), which disappears on `brew upgrade`. If your Node lives in a version-specific folder only (nvm, for example), run `install` again after you change Node versions.

Then:

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose `~/.agent-computer-use/extension`. This step goes away once the extension is listed on the Chrome Web Store.
2. Add the MCP server to your agent (below).
3. Check the setup with `npx @csltd/agent-computer-use doctor`. Every line should say `ok`. Lines that say `info` or `warn` are about the optional Mac app tools and do not make `doctor` fail.

The extension cannot work on its own. Chrome only lets an extension talk to programs on your computer through a native messaging host, so the `install` step is always needed. A Chrome Web Store install has a different extension ID; register it with `npx @csltd/agent-computer-use install --extension-id <id>`.

After upgrading the package, run `install` again and reload the extension. `doctor` reports when the two versions differ.

## Add it to your agent

The MCP server is `npx -y @csltd/agent-computer-use mcp`. Use the full path to `npx` if your agent does not inherit your shell's `PATH`. On Windows, `npx` is a `.cmd` script that most agents can only start through `cmd`, so use `cmd` as the command and put `/c`, `npx` in front of the arguments, for example `claude mcp add -s user agent-computer-use -- cmd /c npx -y @csltd/agent-computer-use mcp`.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.agent-computer-use]
command = "npx"
args = ["-y", "@csltd/agent-computer-use", "mcp"]
```

Claude Code:

```sh
claude mcp add -s user agent-computer-use -- npx -y @csltd/agent-computer-use mcp
```

Gemini CLI, Cursor, Windsurf, Kiro and most other clients (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "agent-computer-use": {
      "command": "npx",
      "args": ["-y", "@csltd/agent-computer-use", "mcp"]
    }
  }
}
```

A short line in your agent instructions helps the agent pick the right tool, for example:

> For browser work, use the `agent-computer-use` MCP. Open tabs with `tab_open` and a short emoji-prefixed `group` name per task, read pages with `snapshot`, act with the `[ref=eN]` references it returns, and close your tabs with `tab_close` when done.

## How it works

```mermaid
flowchart LR
  A1[Agent 1] -->|MCP over stdio| M1[agent-computer-use mcp]
  A2[Agent 2] -->|MCP over stdio| M2[agent-computer-use mcp]
  M1 -->|JSON lines| S[(Unix socket<br>~/.agent-computer-use/broker.sock)]
  M2 -->|JSON lines| S
  S --- H[Native host<br>started by Chrome]
  H -->|native messaging| E[Agent Computer Use extension]
  E -->|chrome.debugger| T[Agent tabs in the background]
```

- Chrome starts the native host when the extension loads. The host listens on a Unix socket that only your user account can open. On Windows it listens on a named pipe, `\\.\pipe\agent-computer-use-<hash>`, instead.
- Each agent runs `agent-computer-use mcp`, which connects to that socket and exposes browser tools.
- The extension opens agent tabs with `active: false`, puts them in a coloured tab group named after the task, and forwards the agent's DevTools commands to those tabs through `chrome.debugger`.
- Clicks and key presses go straight to the page as DevTools input events. Pages see real, trusted events, and your pointer stays where it is.
- The extension detaches the debugger after two quiet minutes, so Chrome's "started debugging this browser" bar shows only while an agent is working. Dismissing that bar stops the agent on that tab.

![Agents read pages as an outline and act by reference](store/images/screenshot-2-page-outline.png)

## Tab groups and colours

Every tab an agent opens goes into a tab group named after its task, so you can see at a glance which tabs belong to an agent and which are yours. A group that already has that title in the window is reused. Otherwise a new one is made.

- Each group title gets its own colour, worked out from the title, so the same task is always the same colour from one run to the next. Grey is not used, because it is what Chrome gives an uncoloured group.
- `tab_open` takes an optional `color` (`grey`, `blue`, `red`, `yellow`, `green`, `pink`, `purple`, `cyan` or `orange`). It repaints the group if it already exists. Without it, an existing group keeps the colour it has.
- `AGENT_COMPUTER_USE_GROUP` sets the title agents use when they do not give one. `AGENT_COMPUTER_USE_COLOR` sets the colour of every new group, in place of the one worked out from the title.

## Settings

Set these in the `env` of the agent's MCP server entry. They are all optional.

| Variable | What it does |
|---|---|
| `AGENT_COMPUTER_USE_GROUP` | The tab group title for tabs opened without a `group`. Defaults to `🤖 Agent task`. |
| `AGENT_COMPUTER_USE_COLOR` | The colour of every new tab group, one of the colours above. Without it, the colour comes from the group title. |
| `AGENT_COMPUTER_USE_ALLOW_CLAIM` | Set to `0` or `false` to leave out `tab_claim`. See [Security](#security). |
| `AGENT_COMPUTER_USE_ALLOW_EVALUATE` | Set to `0` or `false` to leave out `evaluate`. See [Security](#security). |
| `AGENT_COMPUTER_USE_HOME` | Where the host, extension, sockets and desktop helper live. Defaults to `~/.agent-computer-use`. |

## Tools

| Tool | What it does |
|---|---|
| `tabs_list` | Lists every open tab with its id, title, URL and group, and whether you control it |
| `tab_open` | Opens a URL in a new background tab inside a named, coloured tab group |
| `tab_claim` | Takes control of a tab you already have open, for when you ask an agent to work in it |
| `tab_close` | Closes a tab the agent controls |
| `navigate` | Loads a URL, or goes back, forward or reloads, and waits for the page |
| `snapshot` | Returns the page as an outline of headings, text, links and controls, with `[ref=eN]` references |
| `click`, `hover` | Clicks or hovers an element by reference |
| `type`, `press_key` | Types into a field, optionally replacing its value or pressing Enter; presses keys and shortcuts |
| `select_option` | Chooses options in a `<select>` |
| `scroll` | Scrolls an element into view or the page by screens |
| `screenshot` | Captures the viewport or the whole page, in PNG or JPEG |
| `evaluate` | Runs JavaScript in the page and returns the result |
| `console_messages`, `network_requests` | Console output, errors and requests since the agent attached |
| `wait_for` | Waits for text to appear or disappear, or for a number of seconds |
| `handle_dialog` | Accepts or dismisses alert, confirm and prompt dialogs |

Snapshots and element lookups run in an isolated script world, so the page's own scripts cannot see or change them.

## Mac apps (macOS)

On macOS the same MCP server also controls native apps through the Accessibility API. Agents read an app's windows as an outline of controls with `[ref=...]` references and act on them by reference, the same way they work with pages. The user's pointer does not move.

| Tool | What it does | Screen locked |
|---|---|---|
| `desktop_status` | Reports whether the screen is locked, the Accessibility and Screen Recording permissions, and keep-awake | works |
| `desktop_keep_awake` | Keeps the display and system awake, so the screen does not lock on idle, until turned off or logout | works |
| `desktop_apps` | Lists running apps with bundle id, process id and window titles | works |
| `desktop_open` | Opens an app, file or URL in the background | expected to work, not yet tested locked |
| `desktop_focus` | Brings an app to the front, for commands that act on the current selection | expected to work, not yet tested locked |
| `desktop_snapshot` | Returns an app's windows, and optionally its menu bar, as an outline with references | works |
| `desktop_action` | Presses a button or performs another accessibility action, such as ShowMenu or Increment | expected to work, not yet tested locked |
| `desktop_set_value` | Replaces the value of a text field or other editable element | expected to work, not yet tested locked |
| `desktop_menu` | Chooses a menu bar command by its titles, for example `["File", "New Window"]` | expected to work, not yet tested locked |
| `desktop_press_key` | Presses a key or shortcut; Cmd shortcuts run through the menu item that owns them | Cmd shortcuts expected to work, not yet tested locked |
| `desktop_type` | Types text into the app's focused element | no |
| `desktop_screenshot` | Captures an app's front window or the whole screen | no |

macOS keeps apps running behind the lock screen and answers Accessibility reads, but it does not deliver keyboard input and screen captures only show the lock screen. Actions and value changes use the same Accessibility calls as reads, but have not been tested on a locked screen yet. Turn on `desktop_keep_awake` before you leave the Mac so the screen does not lock in the first place.

A reference such as `w0.3.1~a1b2c3` is the control's place in the window, plus a short code made from its role and label. If the window has changed since the snapshot and that place now holds a different control, the action fails with "the element changed" instead of pressing the wrong thing. Take a new `desktop_snapshot` and try again. Results name the control they acted on, for example `Performed Press on Button "Save"`.

`app` can be a name, a bundle id (like `com.apple.TextEdit`, tried as a name too if it is not found) or a process id. `desktop_open` refuses an `app` or `url` that starts with `-`, and `desktop_focus` an `app`, so a value can never be read as an option of the `open` command. Arguments, including the text of `desktop_type`, reach the helper on stdin, so they do not show in a process list.

The tools run a small Swift helper, `src/desktop-helper.swift`, which `install` or the first desktop tool call compiles into `~/.agent-computer-use/desktop`. Compiling needs the Xcode Command Line Tools (`xcode-select --install`).

macOS grants Accessibility and Screen Recording to the app that starts the agent (Codex, Claude, T3 Code, Terminal and so on), and the helper inherits them. If `desktop_status` reports `accessibility: false`, allow that app in System Settings > Privacy & Security > Accessibility, and for screenshots under Screen Recording, then restart it. `desktop_screenshot` says so when Screen Recording is missing. `doctor` only notes missing desktop permissions and never fails because of them, since the Mac app tools are optional.

## Security

- Only this extension can start the native host: its manifest lists the extension's ID in `allowed_origins`.
- The socket lives in `~/.agent-computer-use` with mode `600`, so only processes running as your user can connect. Any such process can use the tools, which is the same trust level as your user account.
- On Windows the named pipe keeps Windows' default access rules: full access for your account, administrators and SYSTEM, and read-only access for everyone else. Read-only access is not enough to send commands, so other standard accounts cannot use the tools, but administrators can. Pipe names are shared by the whole machine, and another account that knows your user name and folder could create the pipe first.
- An agent can only send commands to tabs it opened or claimed. `tab_claim` accepts any tab id, so tell your agents to claim a tab only when you ask. To take the tool away altogether, set `AGENT_COMPUTER_USE_ALLOW_CLAIM=0` (or `false`) in the MCP server's `env`. An agent that a web page has tricked then has no way to grab your signed-in tabs. It is on by default so existing setups keep working.
- `AGENT_COMPUTER_USE_ALLOW_EVALUATE=0` (or `false`) leaves out the `evaluate` tool, so agents cannot run their own JavaScript in the pages of sites you are signed in to, where it could read or change your accounts. `tab_open` and `navigate` then also refuse `javascript:` addresses.
- Those two settings change what one MCP server offers its agent. They do not stop another program running as your user from using the socket.
- Agents can read and change everything in the tabs they control, including signed-in sessions. Keep that in mind before you point an agent at an account.
- On macOS, agents can read and operate every app the user can, through the permissions of the app that runs them.
- The extension's popup lists the tabs agents control and has a button to release them all.

![Chrome shows when an agent is working, and the popup releases agent tabs](store/images/screenshot-3-control.png)

## Privacy

Nothing is sent to the developer or any server. The extension passes page content and tab details only to the local program, which passes them to the agents you connect. See [PRIVACY.md](PRIVACY.md).

## Limitations

- Snapshots cover the main page and same-origin iframes. Cross-origin iframes are listed but not expanded.
- Chrome does not let extensions debug `chrome://` pages, the Chrome Web Store or other extensions' pages.
- Chrome slows timers and animations in background tabs.
- Mac apps built without accessibility support, such as some games and canvas-drawn apps, show few or no controls in `desktop_snapshot`.
- Menu commands and shortcuts that act on the current selection only work in the front app. Call `desktop_focus` first.
- The desktop tools are macOS-only. On Windows and Linux the MCP server offers the browser tools only.
- On Windows and Linux, shortcuts use `Control` rather than `Meta`, for example `Control+a` to select all.

## Uninstall

```sh
npx @csltd/agent-computer-use uninstall
```

On Windows this also deletes the registry keys `install` added. Then remove the extension at `chrome://extensions` and the MCP entry from your agents.

## Development

```sh
git clone https://github.com/konstantinosbotonakis/agent-computer-use.git
cd agent-computer-use
npm install
npm test
node bin/agent-computer-use.mjs install
```

Running `install` from a checkout prints MCP settings that point at the checkout. While developing, load the extension unpacked from the repository's `extension` folder so a reload picks up your changes.

- The [test workflow](.github/workflows/test.yml) runs `npm test` on Linux, macOS and Windows for every pull request. On Windows the install test replaces `reg.exe` with a fake (`test/fixtures/fake-registry.mjs`), so it never writes to the real registry.
- `npm run package:store` builds the Chrome Web Store upload in `dist/`.
- To release, set the same version in `package.json`, `package-lock.json` and `extension/manifest.json` (`npm version <x.y.z> --no-git-tag-version` updates the first two), push to `main`, then publish a GitHub release tagged `v<x.y.z>` from `main`. The [publish workflow](.github/workflows/publish.yml) checks that the release commit is on `main` and that the versions match, runs the tests on macOS and publishes to npm through trusted publishing. Its actions are pinned to commit SHAs, so updating them is a deliberate change.
- `node scripts/render-store-images.mjs` renders the store screenshots and promo tile in `store/images` from the HTML in `store/`.
- [docs/chrome-web-store.md](docs/chrome-web-store.md) has the listing text, permission justifications and data disclosures.

## License

MIT. Built by Custom Services Limited.
