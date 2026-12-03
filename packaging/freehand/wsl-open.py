#!/usr/bin/python3
"""Use Windows file associations for Freehand's ordinary xdg-open calls."""
import base64
from pathlib import Path
import shutil
import subprocess
import sys
from urllib.parse import urlsplit


def windows_target(value):
    if urlsplit(value).scheme in ('http', 'https'):
        return value
    target = str(Path(value).expanduser().resolve(strict=True))
    return subprocess.check_output(['/usr/bin/wslpath', '-w', target], encoding='utf-8').rstrip('\r\n')


def open_arguments(target):
    # Encode the path as data, never as an evaluated PowerShell argument.
    payload = base64.b64encode(target.encode('utf-8')).decode('ascii')
    command = ("$ErrorActionPreference='Stop'; $s=New-Object System.Diagnostics.ProcessStartInfo; "
               f"$s.FileName=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{payload}')); "
               "$s.UseShellExecute=$true; [void][Diagnostics.Process]::Start($s)")
    encoded = base64.b64encode(command.encode('utf-16le')).decode('ascii')
    windows = shutil.which('powershell.exe') or '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
    return [windows, '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded]


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit(2)
    try:
        raise SystemExit(subprocess.run(open_arguments(windows_target(sys.argv[1])), stdin=subprocess.DEVNULL).returncode)
    except (OSError, subprocess.SubprocessError):
        raise SystemExit(1) from None
