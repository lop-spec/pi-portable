"""Pi Web transport for a native Freehand model connection; no model logic."""
import hmac
import json
import os
import secrets
import select
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

from freehand import connections, session
from freehand.runtime import auth

BIND = ('127.0.0.1', 41794)
BASE = f'http://{BIND[0]}:{BIND[1]}'
PROFILE = Path.home() / '.local/share/piweb-freehand/model-relay.json'
ROUTES = {('GET', '/v1/models'), ('POST', '/v1/responses')}
KEY = 'PIWEB_FREEHAND_RELAY_KEY'
NAME = 'Pi Web Models'


def read_profile():
    return json.loads(PROFILE.read_text())


def configure(data):
    PROFILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if PROFILE.exists():
        previous = read_profile()
        data['key'] = previous['key']
    else:
        data['key'] = secrets.token_urlsafe(40)
    # Set up the normal Freehand connection, including its local transport key,
    # without touching any of the user's other profiles or runtime settings.
    settings = session.read_settings()
    found = any(p.get('config', {}).get('api_key_env') == KEY for p in settings.get('connections', {}).values())
    if not found and not PROFILE.exists():
        settings_path = session.settings_path()
        if settings_path.is_file():
            backup = settings_path.with_name(f'config.json.bak-{time.time_ns()}')
            fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as file:
                file.write(settings_path.read_bytes())
        connections.mutate({'name': NAME, 'default': True, 'key': data['key'], 'config': {
            'provider': 'openai-responses', 'api_base': BASE + '/v1', 'auth': 'api_key', 'api_key_env': KEY,
            'model': data['model'], 'reasoning_effort': data['effort']}})
    with tempfile.NamedTemporaryFile('w', dir=PROFILE.parent, delete=False) as file:
        json.dump(data, file)
    os.replace(file.name, PROFILE)


def remember_catalog(data):
    # Keep upstream's own context meter working for namespaced Pi models. No
    # provider credentials or provider configuration are returned by /models.
    rows = json.loads(data).get('data', [])
    with session._settings_lock():
        cache = session.models_cache()
        known = cache.setdefault('models', {})
        for row in rows:
            if not isinstance(row.get('id'), str):
                continue
            fields = {'display_name': row.get('name'), 'context_window': row.get('context_window'),
                      'input_modalities': row.get('input_modalities')}
            known[row['id']] = {**known.get(row['id'], {}), **{k: v for k, v in fields.items() if v is not None}}
        session._atomic_write_json(auth.home() / 'models.json', cache)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_args):
        pass

    def error_json(self, status, text):
        body = json.dumps({'error': {'message': text}}).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def route(self):
        self.close_connection = True
        cfg = read_profile()
        auth_header = self.headers.get('Authorization', '')
        if self.headers.get('Origin') or not hmac.compare_digest(auth_header.encode(), ('Bearer ' + cfg['key']).encode()):
            return self.error_json(401, 'Freehand relay authorization required')
        if self.path == '/health' and self.command == 'GET':
            self.send_response(204)
            self.send_header('Connection', 'close')
            return self.end_headers()
        if (self.command, self.path) not in ROUTES:
            return self.error_json(404, 'Not a Freehand model request')
        length = self.headers.get('Content-Length', '0')
        if not length.isascii() or not length.isdecimal() or (self.command == 'POST' and not int(length)):
            return self.error_json(400, 'A JSON request body is required')
        body = self.rfile.read(int(length)) if self.command == 'POST' else b''
        if self.command == 'POST' and len(body) != int(length):
            return
        proc = None
        started = False
        try:
            proc = subprocess.Popen([cfg['node'], cfg['helper'], cfg['profile'], self.command, self.path,
                                    str(len(body)), self.headers.get('session_id', '')], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            if body:
                proc.stdin.write(body)
                proc.stdin.flush()

            def chunk():
                can_read, _, _ = select.select([proc.stdout, self.connection], [], [])
                if self.connection in can_read:
                    raise ConnectionAbortedError()
                return os.read(proc.stdout.fileno(), 65536)

            buffer = b''
            while b'\n' not in buffer:
                part = chunk()
                if not part:
                    raise OSError('Pi Web model pipe unavailable')
                buffer += part
            metadata, data = buffer.split(b'\n', 1)
            meta = json.loads(metadata)
            if self.path == '/v1/models' and meta['status'] == 200:
                catalog = [data]
                while more := chunk():
                    catalog.append(more)
                data = b''.join(catalog)
                remember_catalog(data)
            self.send_response(meta['status'])
            self.send_header('Content-Type', meta.get('contentType') or 'application/json')
            if meta.get('retryAfter'):
                self.send_header('Retry-After', meta['retryAfter'])
            self.send_header('Connection', 'close')
            self.end_headers()
            started = True
            while True:
                if data:
                    self.wfile.write(data)
                data = chunk()
                if not data:
                    break
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass
        except (OSError, ValueError, KeyError, TypeError):
            if not started:
                self.error_json(502, 'Open Pi Web Desktop to use its model connections.')
        finally:
            if proc:
                # EOF tells the Windows peer to cancel an in-flight model request.
                try:
                    proc.stdin.close()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                proc.stdout.close()

    do_GET = route
    do_POST = route


def ensure():
    token = read_profile()['key']

    def ping():
        try:
            with urlopen(Request(BASE + '/health', headers={'Authorization': 'Bearer ' + token}), timeout=2) as reply:
                return reply.status == 204
        except OSError:
            return False

    if not ping():
        subprocess.Popen([sys.executable, __file__, 'serve'], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        end = time.monotonic() + 5
        while not ping():
            if time.monotonic() >= end:
                raise RuntimeError('The local Freehand model connection could not start')
            time.sleep(0.1)


if __name__ == '__main__':
    if sys.argv[1] == 'configure':
        configure(json.load(sys.stdin))
    elif sys.argv[1] == 'ensure':
        ensure()
    elif sys.argv[1] == 'serve':
        with ThreadingHTTPServer(BIND, Handler) as server:
            server.serve_forever()
