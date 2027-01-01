"""One bounded AT-SPI or X11 operation. Text input travels over stdin."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlparse

import pyatspi as at
from gi.repository import Gio
from PIL import ImageGrab


def command(*args, text=None):
    return subprocess.run(args, input=text, capture_output=True, check=True, text=True, timeout=24).stdout.strip()


def select(items, label):
    if len(items) != 1:
        raise ValueError(f"Expected one {label}, found {len(items)}. Refresh the app list or snapshot.")
    return items[0]


def launch(name, url):
    if not name and not url:
        raise ValueError("Give app, url or both.")
    urls = []
    if url:
        if urlparse(url).scheme in ("http", "https"):
            urls.append(url)
        elif Path(url).is_absolute() and Path(url).is_file() and not url.endswith(".desktop"):
            urls.append(Path(url).as_uri())
        else:
            raise ValueError("Give an HTTP(S) URL or an absolute path to a regular document.")
    # A GUI application can outlive this helper. It must not hold the MCP pipes open.
    stdout, stderr = os.dup(1), os.dup(2)
    with open(os.devnull, "w") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        launch_app(name, urls)
    finally:
        os.dup2(stdout, 1)
        os.dup2(stderr, 2)
    return "Opened."


def launch_app(name, urls):
    if name:
        app = select([item for item in Gio.AppInfo.get_all() if name.casefold() in
                      (item.get_name().casefold(), (item.get_id() or "").casefold())], "installed desktop app")
        app.launch_uris(urls, None)
    else:
        Gio.AppInfo.launch_default_for_uri(urls[0], None)


def reference(node, path):
    key = f"{node.getRoleName()}:{node.name}:{node.get_process_id()}"
    return path + "~" + hashlib.sha256(key.encode()).hexdigest()[:10]


def walk(node, path, menus, depth=0):
    if not node or depth > 30 or (not menus and node.getRole() == at.ROLE_MENU_BAR):
        return
    yield node, path, depth
    for i in range(min(node.childCount, 500)):
        yield from walk(node[i], f"{path}.{i}", menus, depth + 1)


def snapshot(app, menus):
    lines = []
    for node, path, depth in walk(app, str(app.get_process_id()), menus):
        if len(lines) == 500:
            lines.append("Outline truncated at 500 controls.")
            break
        actions = []
        interfaces = node.get_interfaces()
        if "Action" in interfaces:
            action = node.queryAction()
            actions = [action.getName(i) for i in range(action.nActions)]
        value = ""
        if "Text" in interfaces and node.getRole() != at.ROLE_PASSWORD_TEXT:
            value = json.dumps(node.queryText().getText(0, 500), ensure_ascii=False)
        label = json.dumps(node.name[:300], ensure_ascii=False)
        line = f"{'  '*depth}{node.getRoleName()} {label} [ref={reference(node, path)}] {' '.join(actions)} {value}"
        # JSON preserves Unicode line separators. Keep every field on the control's own line.
        lines.append(r"\n".join(line.rstrip().splitlines()))
    return "\n".join(lines)


def resolve(app, ref):
    path = ref.split("~")[0]
    pid, *indices = path.split(".")
    node = app
    if pid != str(app.get_process_id()) or len(indices) > 30:
        raise ValueError("The app changed. Take a new snapshot.")
    for index in indices:
        if not index.isdecimal() or int(index) >= min(node.childCount, 500):
            raise ValueError("The control changed. Take a new snapshot.")
        node = node[int(index)]
    if not node or reference(node, path) != ref:
        raise ValueError("The control changed. Take a new snapshot.")
    return node


def invoke(node, name=None):
    action = node.queryAction()
    if not action.nActions:
        raise ValueError("This control has no action.")
    index = 0 if not name else select([i for i in range(action.nActions)
                                     if action.getName(i).casefold() == name.casefold()], "action")
    label = action.getName(index)
    if not action.doAction(index):
        raise ValueError("The app declined that action.")
    return f"Performed {label}."


def window(app):
    pid = str(app.get_process_id())
    ids = command("xdotool", "search", "--onlyvisible", "--pid", pid).splitlines()
    active = command("xdotool", "getactivewindow")
    return active if active in ids else select(ids, "visible window"), active


def bounds(wid):
    values = dict(line.split("=", 1) for line in command("xdotool", "getwindowgeometry", "--shell", wid).splitlines())
    return [int(values[k]) for k in ("X", "Y", "WIDTH", "HEIGHT")]


def screenshot(wid=None):
    box = None
    if wid:
        x, y, width, height = bounds(wid)
        box = (x, y, x + width, y + height)
    image = ImageGrab.grab(bbox=box, xdisplay=os.environ["DISPLAY"])
    data = io.BytesIO()
    image.save(data, format="PNG")
    return base64.b64encode(data.getvalue()).decode()


def main(op, args):
    name = args.get("app")
    if op == "open":
        return launch(name, args.get("url"))
    if op == "screenshot" and not name:
        return screenshot()
    if op == "keep_awake":
        command("xset", "s", "off" if args["on"] else "default")
        return "Updated the X11 screen saver."
    apps = [app for app in at.Registry.getDesktop(0) if app]
    if op == "status":
        timeout = int(re.search(r"timeout:\s+(\d+)", command("xset", "q"))[1])
        return json.dumps(dict(display=os.environ["DISPLAY"], accessibility=True, screenSaverSeconds=timeout))
    if op == "apps":
        return json.dumps([dict(app=a.name, pid=a.get_process_id(), windows=[w.name for w in a if w]) for a in apps])
    app = select([a for a in apps if name.casefold() in (a.name.casefold(), str(a.get_process_id()))], "running app")
    if op == "snapshot":
        return snapshot(app, args.get("menus"))
    if op == "action":
        return invoke(resolve(app, args["ref"]), args.get("action"))
    if op == "set_value":
        node = resolve(app, args["ref"])
        if not node.getState().contains(at.STATE_EDITABLE) or not node.queryEditableText().setTextContents(args["value"]):
            raise ValueError("The app declined the edit.")
        return "Text replaced."
    if op == "menu":
        node = app
        for label in args["path"]:
            node = select([item for item, _, _ in walk(node, "", True)
                           if item.name.strip() == label.strip() and "menu" in item.getRoleName()], "menu item")
            invoke(node)
            time.sleep(0.1)
        return "Menu item selected."
    wid, active = window(app)
    if op == "focus":
        command("xdotool", "windowactivate", "--sync", wid)
        return "Window activated."
    if op == "screenshot":
        return screenshot(wid)
    if wid != active:
        raise ValueError("Use desktop_focus before sending input.")
    if op == "type":
        command("xdotool", "type", "--clearmodifiers", "--delay", "3", "--file", "-", text=args["text"])
    elif op == "press_key":
        names = {"Enter": "Return", "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left",
                 "ArrowRight": "Right", "Backspace": "BackSpace", "Space": "space", "Control": "ctrl"}
        if not re.fullmatch(r"[a-zA-Z0-9_]+(\+[a-zA-Z0-9_]+)*", args["key"]):
            raise ValueError("Give a key name or shortcut such as Control+s.")
        key = "+".join(names.get(part, part) for part in args["key"].split("+"))
        command("xdotool", "key", "--clearmodifiers", key)
    elif op == "click":
        _, _, width, height = bounds(wid)
        if not (0 <= args["x"] < width and 0 <= args["y"] < height):
            raise ValueError("Coordinates outside the window.")
        command("xdotool", "mousemove", "--window", wid, str(args["x"]), str(args["y"]), "click", "1")
    else:
        raise ValueError("Unknown desktop operation.")
    return "Input sent."


try:
    result = main(sys.argv[1], json.load(sys.stdin))
    print(result)
except Exception as error:
    sys.exit(str(error) or type(error).__name__)
