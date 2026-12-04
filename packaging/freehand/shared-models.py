"""The normal Freehand Responses provider, using Pi's installed transport only for its managed connection."""
from __future__ import annotations

import http.client
import json
import os
import queue
import secrets
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

from freehand.runtime import winproc

BASE = "https://pi-web-models.invalid/v1"
LEGACY_BASE = "http://127.0.0.1:41794/v1"
KEY = "PIWEB_FREEHAND_RELAY_KEY"
NAME = "Pi Web Models"
_guard = threading.Lock()
_worker = None


def managed(url: str) -> bool:
    return isinstance(url, str) and url.rstrip("/") == BASE


def migrate_connection(data: dict) -> None:
    if data.get("api_base") == LEGACY_BASE and data.get("api_key_env") == KEY:
        data.update(api_base=BASE, auth="none")
        data.pop("api_key_env", None)
    for profile in (data.get("connections") or {}).values():
        migrate_connection(profile["config"])


def configure(profile: Path) -> None:
    from freehand import connections, session
    # Do not change existing defaults on every launch. The managed option is a
    # real Freehand connection, next to any of the person's other connections.
    data = session.read_settings()
    migrate_connection(data)
    if any(managed(p["config"].get("api_base")) for p in (data.get("connections") or {}).values()):
        if data != session.read_settings():
            with session._settings_lock():
                session.write_settings(data)
        return
    pi = json.loads((profile / "desktop.json").read_text(encoding="utf-8-sig"))
    try:
        agent = Path(pi["data"]) / ".pi" / "agent"
        settings = json.loads((agent / "settings.json").read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        settings = {}
    provider, model = settings.get("defaultProvider"), settings.get("defaultModel")
    if not (provider and model):
        data_list = json.loads(open_model(urllib.request.Request(BASE + "/models"), timeout=30).read())
        model_key = data_list.get("default_model")
        if not model_key:
            raise ValueError("Pi Web has no available models")
    else:
        model_key = f"{provider}/{model}"
    connections.mutate({"name": NAME, "default": not bool(data.get("model")), "config": {
        "provider": "openai-responses", "api_base": BASE, "auth": "none", "model": model_key,
        **({"reasoning_effort": settings["defaultThinkingLevel"]} if settings.get("defaultThinkingLevel") in
           ("none", "minimal", "low", "medium", "high", "xhigh") else {}),
    }})


def _endpoint():
    global _worker
    with _guard:
        if _worker and _worker[0].poll() is None:
            return _worker[1:]
        profile_text = os.environ.get("FREEHAND_PI_WEB_PROFILE")
        entry = os.environ.get("FREEHAND_PI_MODEL_WORKER")
        if not profile_text or not entry:
            raise OSError("Pi Web Models is available in Freehand Desktop")
        profile = Path(profile_text)
        cfg = json.loads((profile / "desktop.json").read_text(encoding="utf-8-sig"))
        key = secrets.token_urlsafe(48)
        from freehand.runtime.auth import home
        with (home() / "models-runtime.log").open("ab") as log:
            p = winproc.popen([cfg["node"], entry, str(profile), str(home())], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=log)
        ready = queue.Queue(maxsize=1)

        def read_ready():
            try:
                for line in p.stdout:
                    if line.startswith(b'FREEHAND_MODEL_READY '):
                        ready.put(line.removeprefix(b'FREEHAND_MODEL_READY '))
                        break
                else:
                    ready.put(b'')
                while p.stdout.read(65536):
                    pass  # SDK console output stays out of the protocol and logs.
            finally:
                p.stdout.close()

        threading.Thread(target=read_ready, daemon=True, name="freehand-model-ready").start()
        try:
            p.stdin.write((key + "\n").encode("ascii"))
            p.stdin.flush()  # open until the daemon exits; Node closes on EOF
            data = json.loads(ready.get(timeout=30))
            port = data["port"]
            if not isinstance(port, int) or not 0 < port < 65536:
                raise ValueError("invalid model bridge port")
        except (OSError, ValueError, KeyError, TypeError, queue.Empty):
            p.stdin.close()
            if p.poll() is None:
                p.kill()
            p.wait()
            raise OSError("Pi Web model transport could not start; see the Freehand model runtime log") from None
        _worker = p, port, key
        return port, key


def request_for(req):
    if req.full_url not in (BASE + "/models", BASE + "/responses"):
        return req
    port, key = _endpoint()
    headers = {k: v for k, v in req.header_items() if k.lower() != "authorization"}
    headers["Authorization"] = f"Bearer {key}"
    return urllib.request.Request(f"http://127.0.0.1:{port}" + req.full_url[len(BASE) - 3:],
                                  data=req.data, headers=headers, method=req.get_method())


def open_model(req, timeout):
    mapped = request_for(req)
    if mapped is req:
        return urllib.request.urlopen(req, timeout=timeout)
    return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(mapped, timeout=timeout)


def is_web_turn(url, body):
    return url == BASE + "/responses" and body.get("stream", True) and str(body.get("model", "")).startswith("pi-chatgpt-web/")


class WebTurnStalled(Exception):
    pass


def read_web_turn(agent, request, read_stream, make_tracker, make_opener, timeout):
    """Reconnect to the same local worker and resume after the last full SSE event."""
    mapped = request_for(request)
    headers = dict(mapped.header_items())
    headers["X-Freehand-Turn"] = secrets.token_hex(16)
    limit = agent._retry_limit("stream_max_retries")
    cursor = 0
    acknowledged = False
    last_progress = time.monotonic()
    consumed = False

    def lines():
        nonlocal cursor, acknowledged, last_progress
        for attempt in range(limit + 1):
            agent._check_cancel()
            h = {**headers, "X-Freehand-After": str(cursor)}
            if acknowledged:
                h["X-Freehand-Resume"] = "1"
            req = urllib.request.Request(mapped.full_url, data=mapped.data, headers=h, method="POST")
            try:
                with make_tracker(agent) as tracker:
                    with make_opener(tracker, direct=True).open(req, timeout=timeout) as resp:
                        acknowledged = True
                        agent._response_started = True
                        frame = []
                        for line in resp:
                            if line.startswith(b":"):
                                if time.monotonic() - last_progress >= timeout:
                                    raise WebTurnStalled("The original web model turn stopped making progress.")
                                continue
                            if line.strip():
                                frame.append(line)
                            elif any(row.startswith(b"data:") for row in frame):
                                cursor += 1
                                last_progress = time.monotonic()
                                yield from frame
                                yield bytes((10,))
                                frame = []
                            else:
                                frame = []
                        raise EOFError("The connection to the original web model turn closed.")
            except urllib.error.HTTPError:
                raise
            except (OSError, http.client.HTTPException, EOFError):
                agent._check_cancel()
                if attempt == limit:
                    raise
                agent._sleep(0.2)

    events = lines()
    try:
        result = read_stream(events)
        agent._check_cancel()
        consumed = True
        return result
    finally:
        events.close()
        # Successful consumption releases the buffered response. On Stop or
        # exhausted reconnects, the same message cancels the original run.
        close = urllib.request.Request(mapped.full_url, headers={**headers, "X-Freehand-Consumed": str(int(consumed))}, method="DELETE")
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(close, timeout=2):
                pass
        except (OSError, http.client.HTTPException):
            pass
