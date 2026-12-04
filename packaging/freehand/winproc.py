"""Keep Freehand's process semantics when hosted by a Windows GUI."""
import os
import shutil
import signal
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path


def _options(kwargs):
    if os.name == "nt":
        flags = kwargs.get("creationflags", 0)
        if kwargs.pop("start_new_session", False):
            # Freehand's daemon and persistent MCP worker must outlive their caller.
            flags |= subprocess.CREATE_NEW_PROCESS_GROUP
        if not flags & subprocess.DETACHED_PROCESS:
            flags |= subprocess.CREATE_NO_WINDOW
        kwargs["creationflags"] = flags
    return kwargs


def popen(*args, **kwargs):
    return subprocess.Popen(*args, **_options(kwargs))


def run(*args, **kwargs):
    return subprocess.run(*args, **_options(kwargs))


def call(*args, **kwargs):
    return subprocess.call(*args, **_options(kwargs))


def check_output(*args, **kwargs):
    return subprocess.check_output(*args, **_options(kwargs))


def bash():
    if os.name == "nt":
        path = os.environ.get("FREEHAND_BASH")
        if not path or not Path(path).is_file():
            path = shutil.which("bash.exe")
        if path and Path(path).parent != Path(os.environ["SystemRoot"]) / "System32":
            return path
        raise FileNotFoundError("Git Bash is required for Freehand's Bash tool")
    return shutil.which("bash") or shutil.which("sh") or "bash"


@contextmanager
def bash_argv(command):
    shell = bash()
    if os.name != "nt":
        yield [shell, "-lc", command]
        return
    # Windows Git Bash can silently truncate a long -c argument. Keep the
    # login shell, but read the UTF-8 command from a file instead of argv.
    with tempfile.TemporaryDirectory(prefix="freehand-bash-") as folder:
        script = Path(folder) / "command.sh"
        script.write_bytes(command.encode("utf-8"))
        yield [shell, "-lc", 'fh_script=$1; shift; source "$fh_script"', shell, script.as_posix()]


def kill_tree(pid, sig=None):
    if os.name != "nt":
        os.killpg(pid, sig if sig is not None else signal.SIGKILL)
        return
    taskkill = Path(os.environ["SystemRoot"]) / "System32" / "taskkill.exe"
    run([str(taskkill), "/PID", str(pid), "/T", "/F"], stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def kill(process, sig=None):
    if process.poll() is None:
        kill_tree(process.pid, sig)
        if os.name == "nt" and process.poll() is None:
            process.kill()
