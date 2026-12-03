"""Freehand's terminal contract backed by Windows ConPTY, not a pipe masquerading as a TTY."""
import os
import threading
import time
import uuid

from winpty import Backend, PTY, WinptyError
from freehand.runtime.winproc import bash, kill_tree


class WindowsTerminal:
    def __init__(self, cwd, owner):
        self.id, self.owner, self.cwd, self.name = uuid.uuid4().hex, owner, str(cwd), ""
        self.started = time.time()
        self.lock = threading.Lock()
        self.output, self.offset, self.exit = "", 0, None
        self.pty = PTY(100, 30, backend=Backend.ConPTY)
        env = {**os.environ, "TERM": "xterm-256color", "COLORTERM": "truecolor"}
        block = "\0".join(f"{k}={v}" for k, v in sorted(env.items(), key=lambda pair: pair[0].upper())) + "\0\0"
        self.pty.spawn(bash(), cwd=str(cwd), cmdline=" --login -i", env=block)
        self.reader = threading.Thread(target=self._read, daemon=True, name="freehand-conpty")
        self.reader.start()

    def _read(self):
        try:
            while not self.pty.iseof():
                out = self.pty.read(blocking=True)
                if out:
                    with self.lock:
                        self.output += out
                        cut = max(0, len(self.output) - 1_000_000)
                        self.output = self.output[cut:]
                        self.offset += cut
        except (EOFError, WinptyError):
            pass
        finally:
            with self.lock:
                code = self.pty.get_exitstatus()
                self.exit = code if code is not None else -1

    def read(self, after=0):
        with self.lock:
            return {"id": self.id, "cwd": self.cwd, "owner": self.owner, "started": self.started, "name": self.name,
                    "output": self.output[max(0, after - self.offset):], "reset": after < self.offset,
                    "cursor": self.offset + len(self.output), "exit": self.exit}

    def write(self, text):
        if len(text.encode()) > 65536:
            raise ValueError("Terminal input is limited to 64 KB.")
        if not self.pty.isalive():
            raise ValueError("This terminal has exited. Start a new terminal.")
        try:
            self.pty.write(text)
        except WinptyError:
            raise ValueError("This terminal has closed.") from None

    def resize(self, rows, cols):
        if self.pty.isalive():
            try:
                self.pty.set_size(max(10, min(cols, 500)), max(2, min(rows, 200)))
            except WinptyError:
                if self.pty.isalive():
                    raise ValueError("Could not resize the terminal.") from None

    def close(self):
        if self.pty.isalive() and self.pty.pid:
            kill_tree(self.pty.pid)
        self.pty.cancel_io()
        self.reader.join(2)
