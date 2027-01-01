"""One private virtual display and browser per systemd user service."""
import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import struct
import subprocess
import sys
from aiohttp import web, WSMsgType

runtime = Path(os.environ["RUNTIME_DIRECTORY"])
state = Path.cwd()


async def proxy(request):
    # SSH forwards a loopback port to this user's Unix socket. Reject cross-site
    # WebSockets, including connections initiated by a page in the user's browser.
    if not re.fullmatch(r"(localhost|127\.0\.0\.1)(:\d+)?", request.host) or \
            request.headers.get("Origin") != "http://" + request.host:
        raise web.HTTPForbidden()
    ws = web.WebSocketResponse(protocols=("binary",))
    await ws.prepare(request)
    reader, writer = await asyncio.open_unix_connection(runtime / "vnc.sock")

    async def frames():
        while data := await reader.read(65536):
            await ws.send_bytes(data)
        await ws.close()

    task = asyncio.create_task(frames())
    try:
        async for message in ws:
            if message.type != WSMsgType.BINARY:
                break
            writer.write(message.data)
            await writer.drain()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        writer.close()
        await writer.wait_closed()
    return ws


async def supervise(*args):
    child = await asyncio.create_subprocess_exec(*args)
    code = await child.wait()
    raise RuntimeError(f"{args[0]} exited ({code})")


def write_authority(auth):
    # Xauthority uses big-endian, length-prefixed byte strings. FamilyLocal restricts
    # this private cookie to the host. An empty number matches whichever display
    # -displayfd allocates, so both X and its clients read the same record.
    def field(value):
        return struct.pack("!H", len(value)) + value

    auth.touch(mode=0o600)
    auth.write_bytes(struct.pack("!H", 256) + field(os.fsencode(os.uname().nodename)) +
                     field(b"") + field(b"MIT-MAGIC-COOKIE-1") + field(secrets.token_bytes(16)))


async def main():
    auth = runtime / "Xauthority"
    write_authority(auth)
    os.environ["XAUTHORITY"] = str(auth)
    read_fd, write_fd = os.pipe()
    display = await asyncio.create_subprocess_exec(
        "Xtigervnc", "-displayfd", str(write_fd), "-nolisten", "tcp", "-auth", str(auth),
        "-geometry", "1440x900", "-depth", "24", "-rfbport", "-1",
        "-rfbunixpath", str(runtime / "vnc.sock"), "-SecurityTypes", "None", "-noreset",
        pass_fds=(write_fd,))
    os.close(write_fd)
    with os.fdopen(read_fd) as pipe:
        number = int(await asyncio.wait_for(asyncio.to_thread(pipe.readline), 10))
    os.environ["DISPLAY"] = f":{number}"
    # Chromium resolves native manifests relative to its default config directory
    # even with --user-data-dir. Keep both paths private to this session.
    config = state / "config"
    os.environ["XDG_CONFIG_HOME"] = str(config)
    for folder in ("chromium", "BraveSoftware/Brave-Browser"):
        directory = config / folder
        directory.parent.mkdir(parents=True, exist_ok=True)
        if not directory.exists():
            directory.symlink_to(state / "profile", target_is_directory=True)
    os.environ["GTK_MODULES"] = "atk-bridge"
    env = {key: os.environ[key] for key in ("HOME", "XDG_RUNTIME_DIR", "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "GTK_MODULES", "XDG_CONFIG_HOME")}
    (runtime / "display.json").write_text(json.dumps(env))
    subprocess.run(["xset", "s", "off"], check=True)
    app = web.Application()
    app.router.add_get("/websockify", proxy)
    app.router.add_static("/", "/usr/share/novnc")
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    await web.UnixSite(runner, str(runtime / "viewer.sock")).start()
    # systemd tears down the whole process group when any component exits.
    done, _ = await asyncio.wait([
        asyncio.create_task(display.wait()),
        asyncio.create_task(supervise("openbox", "--sm-disable")),
        asyncio.create_task(supervise(sys.argv[1], "--no-first-run", "--no-default-browser-check",
            "--user-data-dir=" + str(state / "profile"), "--load-extension=" + str(state / "extension"),
            "--disable-session-crashed-bubble", "--start-maximized", "about:blank")),
    ], return_when=asyncio.FIRST_COMPLETED)
    for task in done:
        task.result()


asyncio.run(main())
