"""Drive the real Freehand Python stream reader and Bash through a dropped TCP connection."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

from freehand.runtime import providers, shared_models, winproc


class Stopped(Exception):
    pass


class Agent:
    cfg = {"stream_idle_timeout_ms": 10000}

    def __init__(self):
        self._cancel = threading.Event()
        self.abort = None

    def _set_abort(self, abort):
        self.abort = abort
        if abort is not None and self._cancel.is_set():
            abort()

    def _check_cancel(self):
        if self._cancel.is_set():
            raise Stopped()

    def _retry_limit(self, key):
        assert key == "stream_max_retries"
        return 3

    def _sleep(self, seconds):
        self._cancel.wait(seconds)
        self._check_cancel()


repo = Path(__file__).resolve().parents[1]
original = os.environ.get('FREEHAND_SVG_TRANSCRIPT')
if original:
    items = json.loads(Path(original).read_text(encoding='utf8'))['items']
    command = next(c for it in items if it.get('type') == 'function_call' and it.get('name') == 'bash'
                   and (c := json.loads(it['arguments'])['command']).startswith("cat > result.svg <<'SVG'"))
    assert '\nSVG\n' in command and '</svg>' in command
else:
    pretty = '<text>鹈鹕骑自行车</text>\n' * 1024
    command = f"cat > result.svg <<'SVG'\n<svg xmlns='http://www.w3.org/2000/svg'>\n{pretty}</svg>\nSVG\nprintf 'validator reached\n'\n"
    assert len(command) > 16000

worker = winproc.popen([shutil.which('node'), str(repo / 'tests/freehand-web-reconnect-fixture.mjs')],
                       stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    worker.stdin.write(command.encode('utf8'))
    worker.stdin.close()
    port = int(worker.stdout.readline())
    shared_models._endpoint = lambda: (port, 'fixture-key')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def stats():
        with opener.open(f'http://127.0.0.1:{port}/stats', timeout=4) as response:
            return json.load(response)

    seen = []
    body = {'model': 'pi-chatgpt-web/reconnect', 'input': 'draw', 'stream': True}
    result = providers._post(Agent(), shared_models.BASE + '/responses', {'Content-Type': 'application/json'},
                             body, lambda lines: providers.read_stream(lines, lambda kind, item: seen.append(kind)))
    calls = [item for item in result['output'] if item['type'] == 'function_call']
    assert len(calls) == 1 and calls[0]['call_id'] == 'write-once'
    assert seen.count('response.output_text.delta') == 1 and seen.count('response.completed') == 1
    assert stats() == {'starts': 1, 'drops': 1, 'stops': 0}, stats()
    print('Dropped live connection: one submission, one delivered tool, no replayed text')
    cmd = json.loads(calls[0]['arguments'])['command']
    with tempfile.TemporaryDirectory(prefix='freehand-svg-中文-') as wd, winproc.bash_argv(cmd) as argv:
        done = winproc.run(argv, cwd=wd, capture_output=True, stdin=subprocess.DEVNULL, timeout=15)
        assert done.returncode == 0, done.stderr.decode('utf8', 'replace')
        path = Path(wd) / 'result.svg'
        assert ET.parse(path).getroot().tag.endswith('}svg')
        assert done.stdout and (b'validator reached' in done.stdout or b'SVG XML valid' in done.stdout), done.stdout
        print(f'Windows Bash: {len(cmd)} characters passed; {path.stat().st_size} bytes of valid SVG')

    stopped = Agent()
    def cancel_after_first_event(kind, _item):
        if kind == 'response.output_text.delta':
            stopped._cancel.set()
            stopped.abort()
    try:
        providers._post(stopped, shared_models.BASE + '/responses', {'Content-Type': 'application/json'},
                        {**body, 'input': 'stop'}, lambda lines: providers.read_stream(lines, cancel_after_first_event))
    except Stopped:
        pass
    else:
        raise AssertionError('Stop did not cancel')
    assert stats() == {'starts': 2, 'drops': 1, 'stops': 1}, stats()
    print('Stop cancelled the original generation without starting a replacement')
finally:
    if worker.poll() is None:
        worker.terminate()
    worker.wait(timeout=5)
