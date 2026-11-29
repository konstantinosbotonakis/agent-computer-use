# Privacy policy

Agent Computer Use is a Chrome extension plus a small program that runs on your own computer, published by Custom Services Limited. This policy covers both.

## What the extension handles

The extension works only when coding agents on your computer ask it to. It handles:

- **Tab details:** the title, URL and tab group of your open tabs, when an agent asks for the tab list.
- **Profile details:** the email address of the account your Chrome profile is signed in to (if any), the browser's name and when you last used one of its windows. The extension reads the email with Chrome's identity permission. The extension also keeps, in Chrome's extension storage on your computer, the name you give the profile in its popup and a random token that it makes once. The local program looks for that token in the browser's files on your computer, to find which profile folder the extension runs in, and reads that profile's name and account from the browser's own Local State file to label it. Nothing is sent anywhere. Agents use these to tell several profiles apart and to work in the one you used last.
- **Website content:** the text, page structure, screenshots, console messages and network request details of tabs that an agent opened or that you asked it to use.
- **Input you ask an agent to make:** text the agent types and the clicks and key presses it sends to those tabs.

## Where that data goes

The extension sends this data only to the Agent Computer Use program on the same computer, through Chrome native messaging. That program passes it to the coding agents you connected. It does not leave your computer through the extension.

What a coding agent does with the data after that is governed by that agent and its provider, not by Agent Computer Use. Many agents send what they read to a cloud AI model.

## What is not collected

Custom Services Limited collects nothing. The extension and the local program contain no analytics, telemetry, advertising or remote servers, and they store no data beyond what Chrome keeps while a tab is open.

## Limited use

Data from the extension is used only to let your own agents work in your browser. It is not sold, not used for advertising, not used to determine creditworthiness, and not transferred to anyone else.

## Contact

Questions and reports: https://github.com/konstantinosbotonakis/agent-computer-use/issues
