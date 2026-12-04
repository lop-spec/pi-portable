"""Apply the desktop/Windows delta to the hash-pinned Microsoft wheel (not a replacement agent)."""
import re
import shutil
import sys
from pathlib import Path

bundle = Path(__file__).resolve().parent
package = Path(sys.argv[1]).resolve() / 'freehand'


def replace(name, old, new, count=1):
    file = package / name
    text = file.read_text(encoding='utf-8')
    if text.count(old) != count:
        raise RuntimeError(f'Upstream Freehand anchor changed: {name}: {old!r}')
    file.write_text(text.replace(old, new), encoding='utf-8', newline='\n')


for source, target in {
    'winproc.py': 'runtime/winproc.py', 'windows-lock.py': 'runtime/winlock.py',
    'windows-terminal.py': 'windows_terminal.py', 'shared-models.py': 'runtime/shared_models.py',
    'windows-mcp.py': 'windows_mcp.py', 'desktop-shared.py': 'desktop_shared.py',
}.items():
    shutil.copyfile(bundle / source, package / target)

# Windows GUI launches: no detached console window for Git, MCP, Bash or helper processes.
for name in ('cli', 'daemon', 'hooks', 'inputs', 'mcp', 'server', 'session', 'snapshots', 'terminals', 'runtime/agent',
             'tui', 'ui', 'workbench'):
    file = package / f'{name}.py'
    text = file.read_text(encoding='utf-8')
    anchor = '\nfrom __future__ import annotations\n' if name == 'tui' else '\nimport subprocess\n'
    if text.count(anchor) != 1:
        raise RuntimeError(f'Upstream subprocess import changed: {name}')
    text = text.replace(anchor, anchor + 'from freehand.runtime import winproc\n')
    text = re.sub(r'\bsubprocess\.(Popen|run|call|check_output)\(',
                  lambda m: 'winproc.' + ('popen' if m[1] == 'Popen' else m[1]) + '(', text)
    file.write_text(text, encoding='utf-8', newline='\n')

for name, count in (('runtime/agent.py', 1), ('runtime/auth.py', 1), ('session.py', 2), ('control.py', 1),
                    ('snapshots.py', 1), ('workbench.py', 1)):
    file = package / name
    text = file.read_text(encoding='utf-8')
    text, found = re.subn(r'^( +)import fcntl$', r'\1if os.name == "nt":\n\1    from freehand.runtime import winlock as fcntl\n\1else:\n\1    import fcntl', text, flags=re.M)
    if found != count or not re.search('^import os$', text, re.M):
        raise RuntimeError(f'Upstream advisory lock changed: {name}')
    file.write_text(text, encoding='utf-8', newline='\n')

# Windows shares and cannot move a directory with its own locked file open. Keep
# the upstream lock-check/release before the trash move, not a no-op lock.
replace('runtime/agent.py', 'shutil.which("bash") or shutil.which("sh") or "bash"', 'winproc.bash()')
replace('runtime/agent.py', '        with open(outfile, "wb") as f:\n            f.write(f"$ {cmd}\\n".encode())',
        '        with winproc.bash_argv(cmd) as argv, open(outfile, "wb") as f:\n            f.write(f"$ {cmd}\\n".encode())')
replace('runtime/agent.py', '        shell = winproc.bash()\n',
        '')
replace('runtime/agent.py', '            argv = [shell, "-lc", cmd]\n',
        '')
replace('runtime/agent.py', 'os.killpg(proc.pid, signal.SIGKILL)', 'winproc.kill(proc)')
replace('runtime/agent.py', 'os.killpg(p.pid, signal.SIGKILL)', 'winproc.kill(p)', 3)
replace('inputs.py', '["bash", "-lc", command]', '[winproc.bash(), "-lc", command]')
replace('inputs.py', 'os.killpg(proc.pid, signal.SIGTERM)', 'winproc.kill(proc, signal.SIGTERM)')
replace('inputs.py', 'os.killpg(proc.pid, signal.SIGKILL)', 'winproc.kill(proc)')
replace('mcp.py', '    if not hasattr(socket, "AF_UNIX"):',
        '    if os.name == "nt":\n        from freehand.windows_mcp import serve_daemon as serve_pipe\n        return serve_pipe(name, spec, idle_s)\n    if not hasattr(socket, "AF_UNIX"):')
replace('mcp.py', '    if spec.get("persistent") and not spec.get("url") and hasattr(socket, "AF_UNIX"):',
        '    if spec.get("persistent") and not spec.get("url") and os.name == "nt":\n        from freehand.windows_mcp import PersistentClient as PipeClient\n        return PipeClient(name, spec, timeout=timeout)\n    if spec.get("persistent") and not spec.get("url") and hasattr(socket, "AF_UNIX"):')
replace('terminals.py', 'class Terminal:', 'class UnixTerminal:')
with (package / 'terminals.py').open('a', encoding='utf-8') as stream:
    stream.write('\n\nif os.name == "nt":\n    from freehand.windows_terminal import WindowsTerminal as Terminal\nelse:\n    Terminal = UnixTerminal\n')

cli = package / 'cli.py'
text, found = re.subn(r'^    if sys\.platform == "win32" and not any\(a in .*?^        return 2\n', '', cli.read_text(encoding='utf-8'), count=1, flags=re.M | re.S)
if found != 1 or 'Freehand does not run natively' in text:
    raise RuntimeError('Upstream Windows guard changed')
cli.write_text(text, encoding='utf-8', newline='\n')

# Keep the Responses provider, request body, cancellation and stream parser.
replace('runtime/providers.py', 'import urllib.request\n', 'import urllib.request\nfrom freehand.runtime import shared_models\n')
replace('runtime/providers.py', '        if setting in (False, "off") or not getattr(agent, "steerable", False)',
        '        if shared_models.managed(cfg.get("api_base")) or setting in (False, "off") or not getattr(agent, "steerable", False)')
replace('runtime/providers.py', 'def _abortable_opener(tracker: _SocketTracker)', 'def _abortable_opener(tracker: _SocketTracker, direct: bool = False)')
replace('runtime/providers.py', 'return urllib.request.build_opener(_HTTPHandler(), _HTTPSHandler())',
        'return urllib.request.build_opener(_HTTPHandler(), _HTTPSHandler(), *([urllib.request.ProxyHandler({})] if direct else []))')
replace('runtime/providers.py', '            with _abortable_opener(tracker).open(req, timeout=response_timeout(agent)) as resp:',
        '            local = shared_models.request_for(req)\n            with _abortable_opener(tracker, direct=local is not req).open(local, timeout=response_timeout(agent)) as resp:')
replace('runtime/providers.py', '    try:\n        with _SocketTracker(agent) as tracker:\n            local = shared_models.request_for(req)',
        '    try:\n        if shared_models.is_web_turn(url, body):\n            try:\n                return shared_models.read_web_turn(agent, req, read_stream, _SocketTracker, _abortable_opener, response_timeout(agent))\n            except (OSError, EOFError, http.client.HTTPException, StreamInterrupted, StreamFailure, shared_models.WebTurnStalled) as exc:\n                agent._check_cancel()\n                raise HTTPStatusError(400, json.dumps({"error": {"code": "freehand_web_turn_failed", "message": str(exc)}})) from None\n        with _SocketTracker(agent) as tracker:\n            local = shared_models.request_for(req)')
replace('runtime/auth.py', 'import urllib.request\n', 'import urllib.request\nfrom freehand.runtime import shared_models\n')
replace('runtime/auth.py', 'with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as resp:',
        'with shared_models.open_model(urllib.request.Request(url, headers=headers), timeout) as resp:')
replace('runtime/auth.py', 'm.get("id")} for m in data.get("data")', 'm.get("name") or m.get("id")} for m in data.get("data")')
replace('session.py', '"context_window": (m.get("context_window")', '"input_modalities": m.get("input_modalities"),\n             "context_window": (m.get("context_window")')
replace('ui.py', '    return [m["slug"] for m in auth.list_models(key, cfg["api_base"])] if can_list else []',
        '    from freehand.runtime import shared_models\n    if shared_models.managed(cfg.get("api_base")):\n        return [m["slug"] for m in session.refresh_models(key, cfg["api_base"])]\n    return [m["slug"] for m in auth.list_models(key, cfg["api_base"])] if can_list else []')

# Windows file opening and project reveal should go directly to Explorer; /tmp
# and / no longer name a special Windows project or temp root.
replace('workbench.py', '            run(cwd, ["/usr/bin/open", str(cwd)] if sys.platform == "darwin" else ["xdg-open", str(cwd)])',
        '            if sys.platform == "win32":\n                os.startfile(cwd)\n            else:\n                run(cwd, ["/usr/bin/open", str(cwd)] if sys.platform == "darwin" else ["xdg-open", str(cwd)])')
replace('snapshots.py', 'if workdir.resolve() in (home, Path("/")):', 'if workdir.resolve() in (home, Path(workdir.resolve().anchor)):')
for name in ('server.py', 'control.py'):
    replace(name, ', Path("/tmp").resolve()', '')

# Desktop only: resolve live shared assets at the start of each user turn,
# including in resumed sessions. Don't copy rules into the transcript or prompt.md.
replace('runtime/agent.py', '        self.prompt: str = ""\n',
        '        self.prompt: str = ""\n        self._desktop_turn = None\n')
replace('runtime/agent.py', '            status, summary = self.run_turn(interactive=True)\n',
        '            from freehand import desktop_shared\n            with desktop_shared.interactive_turn(self, text):\n                status, summary = self.run_turn(interactive=True)\n')
replace('runtime/agent.py', '        self._last_transport = "http"\n        try:\n            out = self.provider.send',
        '        self._last_transport = "http"\n        if self._desktop_turn:\n            self._desktop_turn.reset()\n        try:\n            out = self.provider.send')
replace('runtime/agent.py', '        if self.stream_listener:\n            self.stream_listener(kind, data)\n',
        '        if self._desktop_turn:\n'
        '            if kind == "response.output_text.delta":\n'
        '                text = self._desktop_turn.visible_delta(str(data.get("delta") or ""))\n'
        '                if not text:\n'
        '                    return\n'
        '                data = {**data, "delta": text}\n'
        '            elif kind in ("response.output_item.done", "response.completed"):\n'
        '                tail = self._desktop_turn.tail()\n'
        '                if tail:\n'
        '                    event = "response.output_text.delta"\n'
        '                    if self.stream_listener:\n'
        '                        self.stream_listener(event, {"delta": tail})\n'
        '                    self.observe("stream", event=event, data={"delta": tail})\n'
        '        if self.stream_listener:\n'
        '            self.stream_listener(kind, data)\n')
replace('runtime/agent.py', '            new_items, calls, reply = self.provider.digest(resp, bool(self.cfg.get("keep_reasoning_items", True)))\n',
        '            new_items, calls, reply = self.provider.digest(resp, bool(self.cfg.get("keep_reasoning_items", True)))\n'
        '            draft = ""\n'
        '            if self._desktop_turn:\n'
        '                reply, draft = self._desktop_turn.clean(reply, new_items, resp.get("usage"))\n')
replace('runtime/agent.py', '                return ("replied" if interactive else "done"), reply',
        '                if self._desktop_turn:\n                    self._desktop_turn.commit(self, draft)\n'
        '                return ("replied" if interactive else "done"), reply')

# Conversation history is paged for interactive display; export/rewind keep the complete history.
from runpy import run_path
run_path(str(bundle / 'port-session-history.py'), init_globals={'replace': replace, 'bundle': bundle, 'package': package})
