"""Start or reattach to the standalone native daemon, without opening a browser."""
import json
import os
import sys
from pathlib import Path

from freehand import daemon
from freehand.runtime import shared_models

profile = Path(sys.argv[1]).resolve()
pi = Path(sys.argv[2]).resolve()
worker = Path(sys.argv[3]).resolve()
git = Path(sys.argv[4]).resolve()
os.environ.update(FREEHAND_HOME=str(profile / "kernel"), FREEHAND_PI_WEB_PROFILE=str(pi),
                  FREEHAND_PI_MODEL_WORKER=str(worker), FREEHAND_BASH=str(git / "bin" / "bash.exe"),
                  PATH=os.pathsep.join([str(Path(__file__).resolve().parent / "bin"), str(git / "cmd"), str(git / "bin"), os.environ.get("PATH", "")]))
# Preserve user profiles/sessions. The daemon itself does not need Electron or
# the Pi desktop process to be running while a task continues in the tray.
shared_models.configure(pi)
print(json.dumps(daemon.ensure(profile)), flush=True)
