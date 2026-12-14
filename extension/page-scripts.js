// The functions agents read and use pages with. They run in the tab's top frame, in a script world
// that the page's own scripts cannot see: the extension's own, through chrome.scripting, when the
// user gave it site access in the popup, and otherwise one that src/browser.mjs makes through the
// debugger. The whole file runs first, once per page through the extension and before every call
// through the debugger, and then runOnSite, which runs one function of agentComputerUsePage by name.
// So that it can run again in the same world, the file only declares functions and sets globals. A
// top-level const or let would fail the second time.
//
// Element references from the latest snapshot live in globalThis.__agentComputerUseRefs inside that
// world until the page navigates. The extension's world lasts while the debugger is off, so with
// site access the references last too.

// With find ({ role, name }, lower case, either may be left out), it walks the page as a snapshot does
// and assigns the same references, but returns only the lines of the elements that match. Matches
// that a snapshot gives no reference, such as headings and dialogs, get one numbered after all of the
// page's controls, so a snapshot's references still work. With read ({ ref }), it returns the text
// that the page, or one element of the latest snapshot, shows, one block per line, and leaves that
// snapshot's references as they are.
function snapshotPage({ maxLength, find, read }) {
  const refs = read ? (globalThis.__agentComputerUseRefs ?? new Map()) : new Map();
  if (!read) globalThis.__agentComputerUseRefs = refs;
  const matches = []; // { line, element }, where element is one that still needs a reference

  const LEAF_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "option", "combobox", "listbox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "heading",
    "img", "progressbar", "meter",
  ]);
  const ACTIONABLE_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "option", "combobox", "listbox", "textbox", "searchbox", "slider", "spinbutton", "treeitem",
  ]);
  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio",
    range: "slider", number: "spinbutton", search: "searchbox",
  };
  const TAG_ROLES = {
    BUTTON: "button", SUMMARY: "button", TEXTAREA: "textbox", OPTION: "option", NAV: "navigation", MAIN: "main",
    HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary", FORM: "form", DIALOG: "dialog",
    TABLE: "table", TR: "row", TH: "columnheader", TD: "cell", UL: "list", OL: "list", LI: "listitem",
    P: "paragraph", IFRAME: "iframe", PROGRESS: "progressbar", METER: "meter",
  };
  const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK"]);

  const clean = (text, limit) => {
    const collapsed = (text ?? "").replace(/\s+/g, " ").trim();
    return collapsed.length > limit ? collapsed.slice(0, limit) + "…" : collapsed;
  };
  // Page text goes between quotes, with the backslashes and quotes in it escaped, so it cannot end
  // the quote and pass for a line or a [ref] of the outline.
  const quote = (text) => '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  const indent = (depth) => "  ".repeat(depth);

  // Every line of the outline is counted as it is made, and the walk stops once there is no room
  // for more, so a huge page is not described in full only to be cut off.
  let used = 0;
  let truncated = false;
  const spend = (line) => {
    used += line.length + 1;
    return line;
  };
  const full = () => {
    if (used >= maxLength) truncated = true;
    return truncated;
  };

  function styleOf(element) {
    return element.ownerDocument.defaultView.getComputedStyle(element);
  }

  // Pages make a control invisible on purpose to draw their own over it (a custom checkbox, a file
  // button), and it is still the control to use. A control is never left out for being transparent
  // or having no size, though the text inside one still counts as hidden when it is transparent.
  // Only things an agent can act on count. An element that merely has a role (an image, an alert)
  // is not a control, so a page cannot keep its text in view by giving it a role.
  function isControl(element) {
    return ACTIONABLE_ROLES.has(roleOf(element));
  }

  function isTransparent(element) {
    return parseFloat(styleOf(element).opacity) === 0;
  }

  function isHidden(element) {
    if (element.hidden || element.getAttribute("aria-hidden") === "true") return true;
    const style = styleOf(element);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return true;
    if (isControl(element)) return false;
    if (parseFloat(style.opacity) === 0) return true;
    // A box with no size clips away what is inside it, if it clips at all.
    const page = element === element.ownerDocument.body || element === element.ownerDocument.documentElement;
    if (!page && style.overflow !== "visible") {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return true;
    }
    return false;
  }

  // Text that nobody can see (no size, or left of or above the page where it cannot be scrolled to)
  // is a way to slip instructions to an agent, so the outline leaves it out. The rectangles are
  // relative to the window, so the scroll position is added to say where the text is on the page.
  function textIsVisible(node) {
    const view = node.ownerDocument.defaultView;
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && rect.height > 0 && rect.right + view.scrollX > 0 && rect.bottom + view.scrollY > 0) return true;
    }
    return false;
  }

  // What an element shows, like innerText but without hidden elements and invisible text. Blocks are
  // set apart by separator.
  function textOf(element, separator = " ") {
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (textIsVisible(node)) parts.push(node.textContent);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED_TAGS.has(node.tagName) || isHidden(node) || isTransparent(node)) return;
      // Blocks and line breaks separate words, as they do in innerText.
      const separate = node.tagName === "BR" || !styleOf(node).display.startsWith("inline");
      if (separate) parts.push(separator);
      for (const child of childNodesOf(node)) walk(child);
      if (separate) parts.push(separator);
    };
    walk(element);
    return parts.join("");
  }

  function roleOf(element) {
    const explicit = element.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit === "presentation" || explicit === "none") return null;
    // A role is a plain word. Anything else the page wrote there is not used.
    if (explicit && /^[a-z][a-z0-9-]*$/i.test(explicit)) return explicit;
    const tag = element.tagName;
    if (tag === "A") return element.hasAttribute("href") ? "link" : null;
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      const type = (element.getAttribute("type") ?? "text").toLowerCase();
      if (type === "hidden") return null;
      return INPUT_ROLES[type] ?? "textbox";
    }
    if (tag === "SELECT") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (tag === "IMG") return element.getAttribute("alt") ? "img" : null;
    if (tag === "svg") return element.getAttribute("aria-label") ? "img" : null;
    if (element.isContentEditable && !element.parentElement?.isContentEditable) return "textbox";
    return TAG_ROLES[tag] ?? null;
  }

  // The name a page gives an element in so many words, with aria-label or aria-labelledby.
  function labelOf(element) {
    const ariaLabel = element.getAttribute("aria-label");
    if (ariaLabel?.trim()) return clean(ariaLabel, 120);
    const labelledBy = element.getAttribute("aria-labelledby");
    if (!labelledBy) return "";
    const text = labelledBy
      .split(/\s+/)
      .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ");
    return clean(text, 120);
  }

  function nameOf(element, role) {
    const label = labelOf(element);
    if (label) return label;
    if (element.labels?.length) return clean([...element.labels].map((label) => textOf(label)).join(" "), 120);
    if (role === "img") return clean(element.getAttribute("alt") ?? element.getAttribute("aria-label"), 120);
    if (["textbox", "searchbox", "combobox", "spinbutton", "listbox"].includes(role)) {
      return clean(element.getAttribute("placeholder") ?? element.getAttribute("title"), 120);
    }
    const text = clean(textOf(element), 120);
    if (text) return text;
    const imageAlt = element.querySelector?.("img[alt]")?.getAttribute("alt");
    return clean(imageAlt ?? element.getAttribute("title"), 120);
  }

  const isMatch = (role, name) => find && (!find.role || role === find.role) && (!find.name || (name ?? "").toLowerCase().includes(find.name));

  function describe(element, role, withRef) {
    let line = "- " + role;
    const name = nameOf(element, role);
    if (name) line += " " + quote(name);
    const attributes = [];
    if (role === "heading") attributes.push("level=" + (Number.parseInt(element.getAttribute("aria-level"), 10) || (/^H[1-6]$/.test(element.tagName) ? element.tagName.slice(1) : 2)));
    if (element.checked === true || element.getAttribute("aria-checked") === "true") attributes.push("checked");
    if (element.selected === true || element.getAttribute("aria-selected") === "true") attributes.push("selected");
    if (element.disabled === true || element.getAttribute("aria-disabled") === "true") attributes.push("disabled");
    const expanded = element.getAttribute("aria-expanded");
    if (expanded) attributes.push(expanded === "true" ? "expanded" : "collapsed");
    if (element.tagName === "SELECT") {
      const chosen = [...element.selectedOptions].map((option) => option.label).join(", ");
      if (chosen) attributes.push("value=" + quote(clean(chosen, 80)));
    } else if (["textbox", "searchbox", "spinbutton", "combobox", "slider"].includes(role) && "value" in element && element.value) {
      attributes.push("value=" + quote(element.type === "password" ? "••••" : clean(element.value, 80)));
    }
    if (role === "link" && element.href) attributes.push("url=" + quote(clean(element.href, 120)));
    if (element === element.ownerDocument.activeElement) attributes.push("focused");
    if (withRef) {
      const ref = "e" + (refs.size + 1);
      refs.set(ref, element);
      attributes.push("ref=" + ref);
    }
    const described = attributes.length ? line + " [" + attributes.join("] [") + "]" : line;
    if (isMatch(role, name)) matches.push({ line: described, element: withRef ? null : element });
    return described;
  }

  function childNodesOf(element) {
    if (element.shadowRoot) return [...element.shadowRoot.childNodes];
    if (element.tagName === "SLOT") {
      const assigned = element.assignedNodes({ flatten: true });
      if (assigned.length) return assigned;
    }
    return [...element.childNodes];
  }

  function isClickable(element, role) {
    if (ACTIONABLE_ROLES.has(role)) return true;
    if (element.hasAttribute("onclick") || (element.hasAttribute("tabindex") && element.tabIndex >= 0)) return true;
    const parent = element.parentElement;
    return styleOf(element).cursor === "pointer" && (!parent || styleOf(parent).cursor !== "pointer");
  }

  // Returns { lines, plain }. A plain subtree has no roles or controls worth listing, so its
  // parent shows it as text.
  function visit(element, depth) {
    if (SKIPPED_TAGS.has(element.tagName) || isHidden(element) || full()) return { lines: [], plain: true, empty: true };
    const role = roleOf(element);
    const clickable = isClickable(element, role);
    if ((role && LEAF_ROLES.has(role)) || (clickable && !role)) {
      return { lines: [spend(indent(depth) + describe(element, role ?? "clickable", clickable))], plain: false };
    }
    // A container (a dialog, a list, the main part) goes by the name the page gave it, if any, since
    // its text is everything inside it.
    if (find && role && role !== "iframe") {
      const label = labelOf(element);
      if (isMatch(role, label)) matches.push({ line: "- " + role + (label ? " " + quote(label) : ""), element });
    }
    if (role === "iframe") {
      let frameDocument = null;
      try {
        frameDocument = element.contentDocument;
      } catch {}
      const header = spend(indent(depth) + "- iframe" + (element.title ? " " + quote(clean(element.title, 80)) : ""));
      if (!frameDocument?.body) return { lines: [header + " (cross-origin, not included)"], plain: false };
      const inner = visit(frameDocument.body, depth + 1);
      const innerText = clean(textOf(frameDocument.body), 300);
      return { lines: [header, ...(inner.plain ? (innerText ? [spend(indent(depth + 1) + "- text: " + quote(innerText))] : []) : inner.lines)], plain: false };
    }

    const childDepth = role ? depth + 1 : depth;
    const children = [];
    for (const node of childNodesOf(element)) {
      if (full()) break;
      if (node.nodeType === Node.TEXT_NODE) children.push(textIsVisible(node) ? { plain: true, text: node.textContent } : { plain: true, empty: true });
      else if (node.nodeType === Node.ELEMENT_NODE) children.push({ ...visit(node, childDepth), element: node });
    }

    if (children.every((child) => child.plain)) {
      if (!role) return { lines: [], plain: true };
      const text = clean(textOf(element), 300);
      return { lines: [spend(indent(depth) + "- " + role + (text ? ": " + quote(text) : ""))], plain: false };
    }

    const lines = role ? [spend(indent(depth) + "- " + role)] : [];
    let plainRun = [];
    const flushPlainRun = () => {
      const text = clean(plainRun.join(" "), 300);
      if (text) lines.push(spend(indent(childDepth) + "- text: " + quote(text)));
      plainRun = [];
    };
    for (const child of children) {
      if (child.plain) {
        if (!child.empty) plainRun.push(child.element ? textOf(child.element) : child.text);
        continue;
      }
      flushPlainRun();
      lines.push(...child.lines);
    }
    flushPlainRun();
    return { lines, plain: false };
  }

  if (read) {
    const root = read.ref ? refs.get(read.ref) : (document.body ?? document.documentElement);
    if (!root?.isConnected) return { error: "Element " + read.ref + " is not on the page any more. Take a new snapshot." };
    const lines = textOf(root, "\n")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    let text = "";
    for (const line of lines) {
      if (text.length + line.length + 1 > maxLength) return { text, truncated: true };
      text += (text ? "\n" : "") + line;
    }
    return { text, truncated: false };
  }

  const header = ["Page: " + document.title, "URL: " + location.href, ""];
  const body = document.body;
  let lines = [];
  if (body) {
    const result = visit(body, 0);
    lines = result.plain ? ["- text: " + quote(clean(textOf(body), 2000))] : result.lines;
  }
  if (find) {
    const listed = matches.slice(0, 50).map(({ line, element }) => {
      if (!element) return line;
      const ref = "e" + (refs.size + 1);
      refs.set(ref, element);
      return line + " [ref=" + ref + "]";
    });
    return { matches: listed, total: matches.length };
  }
  let text = header.concat(lines).join("\n");
  const wasCut = truncated || text.length > maxLength;
  if (wasCut) {
    // Cut between lines, so no line is left half written. The caller adds the note that it was cut.
    const cut = text.length > maxLength ? text.lastIndexOf("\n", maxLength) : text.length;
    text = text.slice(0, cut > 0 ? cut : maxLength);
  }
  return { text, refCount: refs.size, truncated: wasCut };
}

// Where to point the mouse for an element: its middle, in coordinates of the top-level page. It is
// scrolled to the middle of the view first, unless scroll is false, as for the end of a drag, which
// must not move the page away from where the drag starts. It must then be in view already.
function locateElement({ ref, scroll = true }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  if (scroll) element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return { error: "Element " + ref + " has no size on the page, so it cannot be clicked. Use select_option for options of a <select>." };
  }
  const localX = rect.left + rect.width / 2;
  const localY = rect.top + rect.height / 2;
  const { left: x, top: y, topWindow } = boxInTopPage(element, { left: localX, top: localY, width: 0, height: 0 });
  // The extension's marks on the page (see indicator.js) show the user where the agent points, and
  // move their Stop button out of the way first, so the check below and the click find the page.
  globalThis.agentComputerUseIndicator?.pointAt(x, y);
  const hit = element.ownerDocument.elementFromPoint(localX, localY);
  const reachable =
    !hit ||
    element === hit ||
    element.contains(hit) ||
    hit.contains(element) ||
    [...(element.labels ?? [])].some((label) => label.contains(hit));
  if (!reachable) {
    const covering = hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") + (hit.className && typeof hit.className === "string" ? "." + hit.className.trim().split(/\s+/).join(".") : "");
    const text = (hit.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    return { error: "Element " + ref + " is covered by <" + covering + ">" + (text ? ' ("' + text + '")' : "") + ". Close or scroll past it first." };
  }
  if (!scroll && (x < 0 || y < 0 || x > topWindow.innerWidth || y > topWindow.innerHeight)) {
    return { error: "Element " + ref + " is not in view together with where the drag starts. Drag a shorter distance, or scroll so that both are in view." };
  }
  return { x, y };
}

// Where an element is, in CSS pixels of the whole top-level page, after it is scrolled into view.
function elementBox({ ref }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return { error: "Element " + ref + " has no size on the page, so there is nothing to capture." };
  const { left, top, width, height, topWindow } = boxInTopPage(element, rect);
  return { x: left + topWindow.scrollX, y: top + topWindow.scrollY, width, height };
}

// Converts a box in an element's own frame to the viewport of the top-level page, and returns that
// page's window too. A frame's page starts inside its border and padding, and a CSS transform can
// scale the frame. It is not in agentComputerUsePage, since it is no tool's to call.
function boxInTopPage(element, { left, top, width, height }) {
  let frameWindow = element.ownerDocument.defaultView;
  while (frameWindow.frameElement) {
    const frame = frameWindow.frameElement;
    const box = frame.getBoundingClientRect();
    const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
    const scaleX = frame.offsetWidth ? box.width / frame.offsetWidth : 1;
    const scaleY = frame.offsetHeight ? box.height / frame.offsetHeight : 1;
    left = box.left + (frame.clientLeft + parseFloat(style.paddingLeft) + left) * scaleX;
    top = box.top + (frame.clientTop + parseFloat(style.paddingTop) + top) * scaleY;
    width *= scaleX;
    height *= scaleY;
    frameWindow = frameWindow.parent;
  }
  return { left, top, width, height, topWindow: frameWindow };
}

// Finds the file input that a reference stands for and keeps it for the upload that follows. Pages
// often hide the input and show a label of their own, so the reference may also be that label, or an
// element with the input inside it. Without either, it is the page's only file input.
// The files then arrive in parts through receiveFilePart, and putChosenFiles puts them in the input.
function chooseFileInput({ ref, count }) {
  const isFileInput = (element) => element?.tagName === "INPUT" && element.type === "file";
  const all = [...document.querySelectorAll('input[type="file"]')];
  let input = all.length === 1 ? all[0] : null;
  if (ref) {
    const element = globalThis.__agentComputerUseRefs?.get(ref);
    if (!element || !element.isConnected) {
      return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
    }
    input = [element, element.control, element.querySelector?.('input[type="file"]')].find(isFileInput) ?? input;
  }
  if (!input) {
    return { error: (ref ? "Element " + ref + " is not a file input, and the" : "The") + " page has " + all.length + " file inputs. Pass the ref of the input, of its label, or of an element that contains it." };
  }
  if (count > 1 && !input.multiple) return { error: "That file input takes one file." };
  globalThis.__agentComputerUseFileInput = input;
  globalThis.__agentComputerUseUpload = { files: [], parts: [] };
  return { chosen: true };
}

// One part of a file, as base64. The last part of each file makes it a File.
function receiveFilePart({ data, name, type, last }) {
  const upload = globalThis.__agentComputerUseUpload;
  if (!upload) return { error: "The upload was interrupted, by a navigation perhaps. Try upload_file again." };
  const bytes = atob(data);
  const part = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index++) part[index] = bytes.charCodeAt(index);
  upload.parts.push(part);
  if (last) {
    upload.files.push(new File(upload.parts, name, { type, lastModified: Date.now() }));
    upload.parts = [];
  }
  return { received: true };
}

// Puts the received files in the input, as choosing them in the file picker would, events included.
function putChosenFiles() {
  const input = globalThis.__agentComputerUseFileInput;
  const upload = globalThis.__agentComputerUseUpload;
  if (!input?.isConnected || !upload) return { error: "The file input is not on the page any more. Take a new snapshot." };
  const transfer = new DataTransfer();
  for (const file of upload.files) transfer.items.add(file);
  input.files = transfer.files;
  globalThis.__agentComputerUseUpload = null;
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return { count: transfer.files.length };
}

// Scrolls an element to the middle of the view. Unlike locateElement it does not mind that something
// covers it afterwards, or that it has no size, because scrolling there is all that was asked for.
function revealElement({ ref }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  return { revealed: true };
}

function focusElement({ ref, clear }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  element.scrollIntoView({ block: "center", behavior: "instant" });
  element.focus();
  const active = element.ownerDocument.activeElement;
  if (active !== element && !element.contains(active)) {
    return { error: "Element " + ref + " cannot take keyboard focus. Click it first or pick an editable element." };
  }
  if (clear) {
    if (typeof element.select === "function") {
      element.select();
    } else if (element.isContentEditable) {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      const selection = element.ownerDocument.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  return { focused: true };
}

function selectOptions({ ref, values }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  if (element.tagName !== "SELECT") return { error: "Element " + ref + " is not a <select>. Click the control and its options instead." };
  const wanted = new Set(values);
  const chosen = [];
  for (const option of element.options) {
    const matches = wanted.has(option.value) || wanted.has(option.label) || wanted.has(option.textContent.trim());
    if (matches) chosen.push(option.label);
    if (matches || element.multiple) option.selected = matches;
  }
  if (!chosen.length) return { error: "None of " + JSON.stringify(values) + " matches an option of " + ref + "." };
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return { selected: chosen };
}

// Whether the page shows each text, checked here so the page's text does not travel to the agent.
function pageHasText({ text, textGone }) {
  const pageText = document.body?.innerText ?? "";
  return { hasText: Boolean(text) && pageText.includes(text), hasTextGone: Boolean(textGone) && pageText.includes(textGone) };
}

function scrollPage({ pixels }) {
  window.scrollBy(0, pixels);
  return { scrollY: Math.round(window.scrollY), pageHeight: document.documentElement.scrollHeight, viewportHeight: window.innerHeight };
}

function deviceScale() {
  return { ratio: window.devicePixelRatio || 1 };
}

function describePage() {
  return { title: document.title, url: location.href };
}

function documentState() {
  return { readyState: document.readyState, url: location.href };
}

// Browser calls every page function through this one, with the sites of AGENT_COMPUTER_USE_SITES, or
// null for every site, and the same rule as siteAllowed in src/browser.mjs. The address is checked in
// the document that would run the function, so a tab that went to another site before Browser heard
// of it is neither read nor acted on.
function runOnSite({ name, args, sites }) {
  const host = location.hostname.toLowerCase();
  const onSite = !sites || location.href === "about:blank" || sites.some((site) => host === site || host.endsWith("." + site));
  return onSite ? globalThis.agentComputerUsePage[name](args) : { offSite: location.href };
}

globalThis.agentComputerUsePage = {
  runOnSite,
  snapshotPage,
  locateElement,
  elementBox,
  chooseFileInput,
  receiveFilePart,
  putChosenFiles,
  revealElement,
  focusElement,
  selectOptions,
  pageHasText,
  scrollPage,
  deviceScale,
  describePage,
  documentState,
};
