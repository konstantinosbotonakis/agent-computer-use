# Privacy policy

Agent Computer Use is a Chrome extension plus a small program that runs on your own computer, published by Custom Services Limited. This policy covers both.

## What the extension handles

The extension works only when coding agents on your computer ask it to. It handles:

- **Tab details:** the title, URL and tab group of your open tabs, when an agent asks for the tab list.
- **Profile details:** the email address of the account your Chrome profile is signed in to (if any), the name you gave the profile in the extension's popup, the name Chrome shows for the profile, the browser's name and when you last used one of its windows. The email is shared only if you tick **Show agents this profile's account email** in the extension's popup, which grants Chrome's optional identity permission. Until you do, the extension does not read it, and the local program leaves out the account it finds in the browser's files. Clearing the box stops sharing it. The local program reads the profile's name and account from the browser's own Local State file on your computer, after it has found which profile folder the extension runs in (see "What is stored on your computer"). Agents use these details to tell several profiles apart and to work in the one you used last. Every agent you connect can see them, for every profile that has the extension, unless you turn that off with `AGENT_COMPUTER_USE_ALLOW_PROFILE_SWITCH`.
- **Website content:** the text, page structure, screenshots, console messages and network request details of tabs that an agent opened or that you asked it to use, and the name, size and address of files that pages in those tabs download.
- **Input you ask an agent to make:** text the agent types, the clicks, drags and key presses it sends to those tabs, and files on your computer that it puts in a page's file input with `upload_file`.

If you tick **Let agents read pages without the debugging bar** in the popup, Chrome gives the extension access to `http` and `https` sites. The extension uses it only in tabs agents control. There it reads the page with its own scripts instead of the debugger, shows a Stop button, and removes frames of other extensions that keep the debugger out, such as a password manager's offer to save a login. It reads nothing more than the list above, and nothing from your other tabs. Clearing the box takes the access away.

## Desktop tools and Linux servers

If you enable desktop access, an agent can read application names, window titles, controls, text and screenshots. It can also launch apps and send input. Desktop access can show information outside the browser tabs an agent controls.

A managed Linux session runs on your chosen machine. Its browser profile, downloads and application settings persist under `~/.agent-computer-use/servers/<name>`. Uninstalling the session keeps these files. Its viewer uses private Unix sockets. Forwarding the viewer over SSH sends screen contents to the connected viewer and lets the viewer control the desktop. Protect that connection as you would a login.

## What is stored on your computer

The extension keeps three small values in Chrome's extension storage (`chrome.storage.local`), in your profile on your computer. Chrome removes them when you remove the extension.

- `profileLabel`: the name you type under "Name this profile" in the popup, if you do.
- `profileToken`: a random token, made once. It says nothing about you. The local program looks for it in the browser's files on your computer, to find which profile folder the extension runs in.
- `reloadedForBuild`: the build id of the last install that the extension reloaded itself for, which keeps it from reloading again and again.

The local program keeps `~/.agent-computer-use/profile-cache.json`, which records where each token was found (a browser data folder and a profile folder name), so it does not have to look again. `install` also copies the program and the extension to `~/.agent-computer-use`. `uninstall` removes those copies. Delete the folder `~/.agent-computer-use` to remove everything, this cache included.

When an agent records a tab with `recording`, the local program saves screenshots of that tab as an animated PNG in your computer's temporary folder and tells the agent where. It does not delete the file afterwards. You or the agent can.

## Where that data goes

The extension sends the data above only to the Agent Computer Use program on the same computer, through Chrome native messaging. That program passes it to the coding agents you connected. The optional Linux viewer shares the display with clients you connect.

What a coding agent does with the data after that is governed by that agent and its provider, not by Agent Computer Use. Many agents send what they read, including page content, tab titles and addresses, your account email and your profile names, to a cloud AI model.

## What is not collected

Custom Services Limited collects nothing. The extension and the local program contain no analytics, telemetry or advertising. Your browser and other applications have their own privacy settings. Beyond what Chrome keeps while a tab is open, the only things they store are the ones listed under "What is stored on your computer".

## Limited use

Data from the extension is used only to let your own agents work in your browser. It is not sold, not used for advertising, not used to determine creditworthiness, and not transferred to anyone else.

## Contact

Questions and reports: https://github.com/konstantinosbotonakis/agent-computer-use/issues
