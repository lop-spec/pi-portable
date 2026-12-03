"""Exercise the published wheel without a model account or external network."""
import base64
import json
import os
import runpy
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

opener = shutil.which('xdg-open')
assert opener == '/usr/local/bin/xdg-open'
windows = runpy.run_path(opener)
chosen_path = "C:\\Notes\\中文 & 'mark'.md"
args = windows['open_arguments'](chosen_path)
command = base64.b64decode(args[-1]).decode('utf-16le')
assert chosen_path not in command and base64.b64encode(chosen_path.encode()).decode() in command
assert windows['windows_target']('https://example.com') == 'https://example.com'

class LocalChat(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        message = {"role": "assistant", "content": "Native Freehand CI reply"}
        metadata = {"id": "test-chat", "model": "fixture-chat", "created": 0}
        if payload.get("stream"):
            event = {**metadata, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": message, "finish_reason": "stop"}]}
            body = ("data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n").encode()
            content_type = "text/event-stream"
        else:
            reply = {**metadata, "object": "chat.completion", "choices": [{"index": 0, "message": message, "finish_reason": "stop"}]}
            body = json.dumps(reply).encode()
            content_type = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


with tempfile.TemporaryDirectory(prefix="piweb-freehand-") as root, ThreadingHTTPServer(('127.0.0.1', 0), LocalChat) as model:
    threading.Thread(target=model.serve_forever, daemon=True).start()
    home = Path(root) / "home"
    home.mkdir()
    os.environ["FREEHAND_HOME"] = str(home)
    (home / "config.json").write_text(json.dumps({"provider": "openai-chat", "auth": "none", "model": "fixture-chat",
        "api_base": f"http://127.0.0.1:{model.server_port}/v1", "session_titles": "off", "progress_updates": False}))
    workspace = Path(root) / "workspace"
    workspace.mkdir()
    cli = "/opt/freehand/bin/freehand"
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "freehand 0.1.1"
    state = json.loads(subprocess.check_output([cli, "web", "--background"], cwd=workspace, text=True))
    page = urlsplit(state["url"])
    origin = f"{page.scheme}://{page.netloc}"
    token = parse_qs(page.query)["token"][0]

    def call(route, data=None, decode=True):
        body = json.dumps(data).encode() if data is not None else None
        req = urllib.request.Request(origin + route, data=body,
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                              "Origin": origin})
        with urllib.request.urlopen(req, timeout=12) as response:
            raw = response.read()
            return json.loads(raw) if decode else raw

    try:
        assert call("/api/ping")["version"] == "0.1.1"
        assert b"Freehand" in call("/", decode=False)
        assert call("/api/trust", {"cwd": str(workspace), "trusted": True})["ok"]
        sid = call("/api/sessions", {"cwd": str(workspace)})["id"]
        result = call(f"/api/sessions/{sid}/shell", {"command": "printf 'native freehand\\n' > marker && cat marker", "share": False})
        assert "native freehand" in result["output"], result
        assert (workspace / "marker").read_text() == "native freehand\n"
        call(f"/api/sessions/{sid}/message", {"text": "【测试任务】reply briefly"})
        transcript = home / "sessions" / sid / "transcript.json"
        until = time.monotonic() + 15
        while time.monotonic() < until:
            try:
                if "Native Freehand CI reply" in transcript.read_text():
                    break
            except FileNotFoundError:
                pass
            time.sleep(0.1)
        else:
            raise AssertionError("The local model reply never reached Freehand's transcript")
    finally:
        call("/api/shutdown", {})
print("PASS: original Freehand workbench, native session, Bash and transcript")
