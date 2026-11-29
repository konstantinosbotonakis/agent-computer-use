// These functions run inside the page through Runtime.evaluate, in an isolated script world
// that the page's own scripts cannot see. Each function must be self-contained because it is
// sent as source text. Element references from the latest snapshot live in
// globalThis.__agentComputerUseRefs inside that isolated world until the page navigates.

export function snapshotPage({ maxLength }) {
  const refs = new Map();
  globalThis.__agentComputerUseRefs = refs;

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

  // What an element shows, like innerText but without hidden elements and invisible text.
  function textOf(element) {
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (textIsVisible(node)) parts.push(node.textContent);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED_TAGS.has(node.tagName) || isHidden(node) || isTransparent(node)) return;
      // Blocks and line breaks separate words, as they do in innerText.
      const separate = node.tagName === "BR" || !styleOf(node).display.startsWith("inline");
      if (separate) parts.push(" ");
      for (const child of childNodesOf(node)) walk(child);
      if (separate) parts.push(" ");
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

  function nameOf(element, role) {
    const ariaLabel = element.getAttribute("aria-label");
    if (ariaLabel?.trim()) return clean(ariaLabel, 120);
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (clean(text, 120)) return clean(text, 120);
    }
    if (element.labels?.length) return clean([...element.labels].map(textOf).join(" "), 120);
    if (role === "img") return clean(element.getAttribute("alt") ?? element.getAttribute("aria-label"), 120);
    if (["textbox", "searchbox", "combobox", "spinbutton", "listbox"].includes(role)) {
      return clean(element.getAttribute("placeholder") ?? element.getAttribute("title"), 120);
    }
    const text = clean(textOf(element), 120);
    if (text) return text;
    const imageAlt = element.querySelector?.("img[alt]")?.getAttribute("alt");
    return clean(imageAlt ?? element.getAttribute("title"), 120);
  }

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
    return attributes.length ? line + " [" + attributes.join("] [") + "]" : line;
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

  const header = ["Page: " + document.title, "URL: " + location.href, ""];
  const body = document.body;
  let lines = [];
  if (body) {
    const result = visit(body, 0);
    lines = result.plain ? ["- text: " + quote(clean(textOf(body), 2000))] : result.lines;
  }
  let text = header.concat(lines).join("\n");
  if (truncated || text.length > maxLength) {
    // Cut between lines, so no line is left half written.
    const cut = text.length > maxLength ? text.lastIndexOf("\n", maxLength) : text.length;
    text = text.slice(0, cut > 0 ? cut : maxLength) + "\n[Snapshot truncated at " + maxLength + " characters. Scroll or use evaluate to read the rest.]";
  }
  return { text, refCount: refs.size };
}

export function locateElement({ ref }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return { error: "Element " + ref + " has no size on the page, so it cannot be clicked. Use select_option for options of a <select>." };
  }
  const localX = rect.left + rect.width / 2;
  const localY = rect.top + rect.height / 2;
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
  // Convert from the element's own frame to coordinates of the top-level page.
  let x = localX;
  let y = localY;
  let frameWindow = element.ownerDocument.defaultView;
  while (frameWindow.frameElement) {
    const frameRect = frameWindow.frameElement.getBoundingClientRect();
    x += frameRect.left;
    y += frameRect.top;
    frameWindow = frameWindow.parent;
  }
  return { x, y };
}

// Scrolls an element to the middle of the view. Unlike locateElement it does not mind that something
// covers it afterwards, or that it has no size, because scrolling there is all that was asked for.
export function revealElement({ ref }) {
  const element = globalThis.__agentComputerUseRefs?.get(ref);
  if (!element || !element.isConnected) {
    return { error: "Element " + ref + " is not on the page any more. Take a new snapshot." };
  }
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  return { revealed: true };
}

export function focusElement({ ref, clear }) {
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

export function selectOptions({ ref, values }) {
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
export function pageHasText({ text, textGone }) {
  const pageText = document.body?.innerText ?? "";
  return { hasText: Boolean(text) && pageText.includes(text), hasTextGone: Boolean(textGone) && pageText.includes(textGone) };
}

export function scrollPage({ pixels }) {
  window.scrollBy(0, pixels);
  return { scrollY: Math.round(window.scrollY), pageHeight: document.documentElement.scrollHeight, viewportHeight: window.innerHeight };
}

export function deviceScale() {
  return { ratio: window.devicePixelRatio || 1 };
}

export function describePage() {
  return { title: document.title, url: location.href };
}
