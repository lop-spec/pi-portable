"""Persistent stdio MCP on a Windows named pipe (CPython has no AF_UNIX on Windows)."""
from __future__ import annotations

import hashlib
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from multiprocessing.connection import Client as PipeClient, Listener
from pathlib import Path

from freehand.runtime import auth, winproc


def _endpoint(name, spec):
    from freehand.mcp import expand
    identity = [str(auth.home().resolve()), name, spec.get('command'), spec.get('args'), spec.get('cwd'),
                {str(k): expand(v) for k, v in (spec.get('env') or {}).items()}]
    key = hashlib.sha256(json.dumps(identity, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    path = auth.home() / 'mcp' / (key + '.json')
    return rf'\\.\pipe\freehand-mcp-{key}', path


def serve_daemon(name, spec, idle_s):
    from freehand.mcp import Client, TIMEOUT_S
    address, file = _endpoint(name, spec)
    key = secrets.token_bytes(32)
    try:
        listener = Listener(address=address, family='AF_PIPE', authkey=key)
    except PermissionError:  # another process owns this same named pipe
        return 0
    with listener, Client(name, {**spec, 'persistent': False}) as server:
        inbox = queue.Queue()
        accept_next = threading.Event()
        accept_next.set()

        def accept():
            while True:
                accept_next.wait()
                accept_next.clear()
                try:
                    inbox.put(listener.accept())
                except OSError:
                    return
                except Exception as error:
                    # An invalid handshake is unrelated to the real stdio server.
                    from multiprocessing import AuthenticationError
                    if not isinstance(error, AuthenticationError):
                        raise
                    accept_next.set()

        thread = threading.Thread(target=accept, daemon=True, name='freehand-mcp-pipe')
        thread.start()
        file.parent.mkdir(parents=True, exist_ok=True)
        temp = file.with_suffix(f'.{os.getpid()}.tmp')
        temp.write_text(key.hex(), encoding='ascii')
        os.replace(temp, file)
        try:
            while True:
                try:
                    conn = inbox.get(timeout=idle_s)
                except queue.Empty:
                    return 0
                with conn:
                    try:
                        if not conn.poll(TIMEOUT_S):
                            continue
                        data = json.loads(conn.recv_bytes())
                        op = data.get('op')
                        if op == 'stop':
                            conn.send_bytes(b'{"ok":true}')
                            return 0
                        result = ({'ok': True} if op == 'ping' else {'tools': server.tools()} if op == 'tools' else
                                  {'result': server.call(data['tool'], data['arguments'])} if op == 'call' else
                                  {'error': 'Unknown persistent MCP operation'})
                        conn.send_bytes(json.dumps(result, ensure_ascii=False).encode())
                    except (OSError, EOFError):
                        pass
                    except Exception as error:
                        try:
                            conn.send_bytes(json.dumps({'error': str(error)}).encode())
                        except OSError:
                            pass
                    finally:
                        accept_next.set()
        finally:
            file.unlink(missing_ok=True)


class PersistentClient:
    def __init__(self, name, spec, timeout):
        self.name, self.timeout = name, timeout
        self.address, self.file = _endpoint(name, spec)

    def request(self, payload, timeout=None):
        from freehand.mcp import McpError
        key = bytes.fromhex(self.file.read_text(encoding='ascii'))
        with PipeClient(self.address, family='AF_PIPE', authkey=key) as conn:
            conn.send_bytes(json.dumps(payload, ensure_ascii=False).encode())
            if not conn.poll(self.timeout if timeout is None else timeout):
                raise McpError('The persistent MCP server did not answer in time')
            response = json.loads(conn.recv_bytes())
        if response.get('error'):
            raise McpError(response['error'])
        return response

    def __enter__(self):
        from freehand.mcp import McpError
        from multiprocessing import AuthenticationError

        def available():
            try:
                return self.request({'op': 'ping'}, timeout=2).get('ok')
            except (OSError, EOFError, ValueError, McpError, AuthenticationError):
                return False

        if not available():
            winproc.popen([sys.executable, '-m', 'freehand', 'mcp', '_daemon', self.name], stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            end = time.monotonic() + min(15, self.timeout)
            while not available():
                if time.monotonic() >= end:
                    raise McpError('The persistent MCP server did not start in time')
                time.sleep(.05)
        return self

    def __exit__(self, *exc):
        pass

    def tools(self):
        return self.request({'op': 'tools'})['tools']

    def call(self, tool, arguments):
        return self.request({'op': 'call', 'tool': tool, 'arguments': arguments})['result']
