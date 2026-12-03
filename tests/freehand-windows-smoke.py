"""Run the packaged Windows kernel through real Bash, ConPTY, Git, MCP and a complete local model turn."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, build_opener, ProxyHandler

from freehand import daemon, mcp, session
from freehand.runtime import winproc


class Fixture(BaseHTTPRequestHandler):
    received = []

    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.received.append(payload)
        messages = payload.get('messages') or []
        used = any(m.get('role') == 'tool' for m in messages)
        choice = ({'delta': {'role': 'assistant', 'content': 'FREEHAND_NATIVE_TURN_OK'}, 'finish_reason': 'stop'} if used else
                  {'delta': {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'ci-bash', 'type': 'function',
                    'function': {'name': 'bash', 'arguments': json.dumps({'command': "printf 'tool-result\\n' > tool.txt; cat tool.txt"})}}]},
                   'finish_reason': 'tool_calls'})
        result = {'id': 'ci-chat', 'model': 'fixture', 'created': 1, 'object': 'chat.completion.chunk',
                  'choices': [{'index': 0, **choice}]}
        body = f'data: {json.dumps(result)}\n\ndata: [DONE]\n\n'.encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def until(fn, message, seconds=25):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if value := fn():
            return value
        time.sleep(.1)
    raise AssertionError(message)


with tempfile.TemporaryDirectory(prefix='freehand-win-') as tmp, ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as model:
    project = Path(tmp) / '中文 & notes'
    project.mkdir()
    home = Path(tmp) / 'home'
    home.mkdir()
    os.environ['FREEHAND_HOME'] = str(home)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    (home / 'config.json').write_text(json.dumps({'provider': 'openai-chat', 'auth': 'none', 'model': 'fixture',
        'api_base': f'http://127.0.0.1:{model.server_port}/v1', 'session_titles': 'off', 'progress_updates': False,
        'model_catalog_url': ''}), encoding='utf-8')
    cli = [sys.executable, '-X', 'utf8', '-m', 'freehand']
    assert winproc.check_output([*cli, '--version'], text=True).strip() == 'freehand 0.1.1'
    state = json.loads(winproc.check_output([*cli, 'web', '--background'], cwd=project, text=True))
    page = urlsplit(state['url'])
    origin = f'{page.scheme}://{page.netloc}'
    token = parse_qs(page.query)['token'][0]
    http = build_opener(ProxyHandler({}))

    def call(route, data=None):
        req = Request(origin + route, data=None if data is None else json.dumps(data).encode(),
                      headers={'Authorization': f'Bearer {token}', 'Origin': origin, 'Content-Type': 'application/json'})
        with http.open(req, timeout=20) as response:
            return json.load(response)

    try:
        assert call('/api/ping')['version'] == '0.1.1'
        assert call('/api/trust', {'cwd': str(project), 'trusted': True})['ok']
        sid = call('/api/sessions', {'cwd': str(project)})['id']
        route = f'/api/sessions/{sid}'
        response = call(route + '/shell', {'command': "printf 'win-bash\\n' > marker; cat marker", 'share': False})
        assert 'win-bash' in response['output']
        assert (project / 'marker').read_text() == 'win-bash\n'
        term_route = '/api/workbench/terminal'
        term = call(term_route, {'session': sid, 'action': 'start'})['id']
        terminal = {'id': term, 'session': sid}
        try:
            call(term_route, {**terminal, 'action': 'resize', 'rows': 37, 'cols': 111})
            call(term_route, {**terminal, 'action': 'input', 'text': "test -t 0 && printf 'PTY_%s\\n' OK; stty size\r"})
            from urllib.parse import urlencode
            query = '/api/workbench/terminals?' + urlencode(terminal)
            out = until(lambda: next((x['output'] for x in call(query)['items'] if 'PTY_OK' in x['output']), ''),
                        'terminal was not a working interactive PTY')
            assert '37 111' in out or '37 111' in until(lambda: next((x['output'] for x in call(query)['items'] if '37 111' in x['output']), ''),
                                                       'ConPTY resize was not reported by Bash')
        finally:
            call(term_route, {**terminal, 'action': 'close'})
        print('PASS Windows Bash and ConPTY', flush=True)
        call(route + '/message', {'text': '【测试任务】Use your Bash tool and report its result.'})
        transcript = home / 'sessions' / sid / 'transcript.json'
        until(lambda: transcript.is_file() and 'FREEHAND_NATIVE_TURN_OK' in transcript.read_text(encoding='utf-8'),
              'Model tool result did not return to the Freehand transcript')
        assert (project / 'tool.txt').read_text() == 'tool-result\n'
        until(lambda: not call('/api/ping')['busy'], 'model turn did not settle')
        assert len(Fixture.received) == 2
        result_items = [item for item in Fixture.received[-1]['messages'] if item.get('role') == 'tool']
        assert any('tool-result' in str(item.get('content')) for item in result_items), result_items
        assert (home / 'sessions' / sid / 'snapshots.json').is_file()
        assert any((home / 'snapshots').glob('*/HEAD'))
        assert (home / 'sessions' / sid / 'prompt.md').read_text(encoding='utf-8').startswith(session.PROMPT.read_text(encoding='utf-8'))
        print('PASS original prompt, turn, persisted transcript, Bash tool round trip and Git snapshot', flush=True)
        process = winproc.popen([winproc.bash(), '-lc', 'sleep 90 & wait'], cwd=project, stdin=subprocess.DEVNULL)
        time.sleep(.15)
        winproc.kill(process)
        assert process.wait(5) != 0
        saved = (home / 'sessions' / sid / '.state' / 'meta.json').read_bytes()
        assert saved
        fixture = Path(tmp) / 'mcp-fixture.py'
        fixture.write_text('''import json, os, sys
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req:
        continue
    result = {'tools': [{'name': 'windows_fixture'}]} if req['method'] == 'tools/list' else {}
    if req['method'] == 'tools/call':
        result = {'content': [{'type': 'text', 'text': str(os.getpid())}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
''', encoding='utf-8')
        spec = {'command': sys.executable, 'args': [str(fixture)], 'persistent': True}
        session.save_setting('mcp_servers', {'fixture': spec})
        with mcp.open_client('fixture', {**spec, 'persistent': False}, timeout=10) as once:
            assert once.tools() == [{'name': 'windows_fixture'}]
        with mcp.open_client('fixture', spec, timeout=10) as first:
            pid = first.call('windows_fixture', {})
        with mcp.open_client('fixture', spec, timeout=10) as again:
            try:
                assert again.tools() == [{'name': 'windows_fixture'}]
                assert again.call('windows_fixture', {}) == pid
            finally:
                again.request({'op': 'stop'})
                until(lambda: not again.file.exists(), 'persistent MCP fixture did not exit')
        print('PASS one-shot and persistent MCP on Windows', flush=True)
    finally:
        try:
            until(lambda: not call('/api/ping')['busy'], 'test daemon was still busy')
            call('/api/shutdown', {})
            until(lambda: not daemon.state_path().exists(), 'test daemon did not exit')
        finally:
            model.shutdown()
