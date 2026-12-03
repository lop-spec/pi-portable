"""Exercise the published wheel without a model account or external network."""
import json
import os
import subprocess
import tempfile
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

with tempfile.TemporaryDirectory(prefix="piweb-freehand-") as root:
    os.environ["FREEHAND_HOME"] = f"{root}/home"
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
        assert (Path(os.environ["FREEHAND_HOME"]) / "sessions" / sid / "transcript.json").is_file()
    finally:
        call("/api/shutdown", {})
print("PASS: original Freehand workbench, native session, Bash and transcript")
