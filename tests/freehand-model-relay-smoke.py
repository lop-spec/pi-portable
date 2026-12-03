"""Provision the original Freehand config and call the loopback relay as Freehand does."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from freehand import connections, session
from freehand.runtime import auth

os.environ['FREEHAND_HOME'] = str(Path(tempfile.mkdtemp()) / 'freehand')
helper = Path(os.environ['FREEHAND_HOME']).parent / 'fixture.py'
helper.write_text('''import json, sys, time
_, _, method, route, count, _ = sys.argv
if route == '/v1/models':
    print(json.dumps({'status': 200, 'contentType': 'application/json'}), flush=True)
    print(json.dumps({'data': [{'id': 'fixture-model', 'context_window': 192000}]}), flush=True)
else:
    assert json.loads(sys.stdin.buffer.read(int(count)))['instructions'] == 'unchanged'
    print(json.dumps({'status': 200, 'contentType': 'text/event-stream'}), flush=True)
    time.sleep(0.1)
    print('data: first\\n', flush=True)
    print('data: second\\n', flush=True)
''')
relay = '/opt/piweb-freehand/model-relay.py'
settings = {'node': sys.executable, 'helper': str(helper), 'profile': 'test', 'model': 'fixture-model', 'effort': 'xhigh'}
subprocess.run([sys.executable, relay, 'configure'], input=json.dumps(settings), text=True, check=True)
subprocess.run([sys.executable, relay, 'ensure'], check=True)
profile = connections.overview()
active = next(item for item in profile['items'] if item['id'] == profile['active'])
assert active['name'] == 'Pi Web Models' and active['config']['model'] == 'fixture-model' and active['credential']['ready']
assert session.read_settings()['reasoning_effort'] == 'xhigh'
base = active['config']['api_base']
key = auth.Store().api_keys()[active['config']['api_key_env']]
assert auth.list_models(key, base)[0]['slug'] == 'fixture-model'
assert session.context_window('fixture-model') == 192000
request = Request(base + '/responses', data=b'{"instructions":"unchanged"}', headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
with urlopen(request, timeout=6) as res:
    assert res.headers['Content-Type'] == 'text/event-stream'
    assert res.read() == b'data: first\n\ndata: second\n\n'
try:
    urlopen(base + '/models', timeout=3)
except HTTPError as error:
    assert error.code == 401
else:
    raise AssertionError('A connection without the local relay key was admitted')
print('PASS: default Freehand model profile, private loopback, model list and streamed Responses')
