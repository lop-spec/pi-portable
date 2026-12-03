"""Import Freehand's own sessions, workspaces and snapshots, never Pi or provider credentials."""
import argparse
import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from freehand.runtime import winproc
from freehand.runtime.shared_models import migrate_connection

p = argparse.ArgumentParser()
p.add_argument('source', type=Path, help='Read-only export of the old Freehand home')
p.add_argument('destination', type=Path, help='New Windows Freehand kernel home (not yet in use)')
args = p.parse_args()
source, destination = args.source.resolve(strict=True), args.destination.resolve()
if destination.exists():
    raise SystemExit('Destination already exists; existing sessions were not overwritten.')
base = '/home/freehand/.freehand'


def path_to_windows(value):
    if not isinstance(value, str):
        return value
    if value == base or value.startswith(base + '/'):
        return str(destination / value[len(base):].lstrip('/'))
    match = re.fullmatch(r'/mnt/([a-z])(?:/(.*))?', value)
    if match:
        return str(Path(match[1].upper() + ':/') / (match[2] or ''))
    return value


path_keys = {'cwd', 'workdir', 'project', 'folder', 'path', 'output', 'archive', 'file', 'realpath'}


def settings_paths(value):
    if isinstance(value, dict):
        return {(path_to_windows(k) if k.startswith((base + '/', '/mnt/')) else k):
                path_to_windows(v) if k in path_keys else settings_paths(v) for k, v in value.items()}
    if isinstance(value, list):
        return [settings_paths(v) for v in value]
    return value


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def change(path):
    if not path.is_file():
        return
    before = read(path)
    data = settings_paths(before)
    if isinstance(data, dict):
        migrate_connection(data)
    if data != before:
        write(path, data)


def replace_snapshot_repo(repo):
    wd = repo / 'workdir'
    if not wd.is_file():
        return
    target = Path(path_to_windows(wd.read_text(encoding='utf-8').strip()))
    if not target.drive:
        return
    wd.write_text(str(target), encoding='utf-8')
    cfg = repo / 'config'
    if cfg.is_file():
        winproc.run(['git', 'config', '--file', str(cfg), 'core.worktree', target.as_posix()],
                    capture_output=True, check=True)
    alt = repo / 'objects' / 'info' / 'alternates'
    if alt.is_file():
        paths = [path_to_windows(text) for text in alt.read_text(encoding='utf-8').splitlines() if text]
        alt.write_text(''.join(Path(text).as_posix() + '\n' for text in paths), encoding='utf-8')
    if repo.parent.name == 'snapshots':
        absolute = target.resolve()
        key = hashlib.sha256(str(absolute).encode('utf-8')).hexdigest()[:16]
        name = repo.with_name(f'{absolute.name or "root"}-{key}')
        repo.rename(name)
        return name, target
    return repo, target


def repair_snapshot_head(repo):
    # Only the imported copy is repaired. A crash can flush a ref but leave its
    # latest loose objects empty. Recover the most recent complete Git commit.
    run = lambda *a: winproc.run(['git', f'--git-dir={repo}', f'--work-tree={repo}', *a],
                                 capture_output=True, encoding='utf-8', errors='replace')
    def usable(oid):
        if not re.fullmatch('[a-f0-9]{40}', oid or ''):
            return False
        walk = run('rev-list', '--objects', '--missing=print', oid)
        return not walk.returncode and not any(line.startswith('?') for line in walk.stdout.splitlines())
    pending = [obj for obj in (repo / 'objects').glob('[0-9a-f][0-9a-f]/*')
               if obj.is_file() and len(obj.name) == 38 and obj.stat().st_size == 0]
    head = run('rev-parse', 'HEAD').stdout.strip()
    if not pending and usable(head):
        return usable, False
    log = repo / 'logs/HEAD'
    ids = [oid for row in (log.read_text(encoding='utf-8', errors='replace').split('\n') if log.is_file() else [])
           for oid in row.split(' ', 2)[:2]]
    recovered = next((oid for oid in [head, *reversed(ids)] if usable(oid)), None)
    for obj in pending:
        obj.chmod(0o600)  # Git makes its loose objects read-only.
        obj.unlink()
    ref = run('symbolic-ref', 'HEAD').stdout.strip()
    if not ref.startswith('refs/heads/'):
        raise RuntimeError('Cannot recover this detached snapshot store')
    branch = repo / Path(ref)
    if recovered:
        branch.parent.mkdir(parents=True, exist_ok=True)
        branch.write_text(recovered + '\n', encoding='ascii')
    else:
        branch.unlink(missing_ok=True)
    (repo / 'index').unlink(missing_ok=True)
    if (repo / 'logs').is_dir():
        shutil.rmtree(repo / 'logs')
    checked = run('fsck', '--full', '--no-reflogs')
    if checked.returncode:
        raise RuntimeError('Imported Git snapshot store has corruption beyond a recoverable head')
    return usable, True


destination.parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix='.freehand-import-', dir=destination.parent) as temporary:
    output = Path(temporary) / 'kernel'
    output.mkdir()
    for name in ('sessions', 'trash', 'workspaces', 'snapshots', 'worktrees', 'skills', 'commands'):
        if (source / name).is_dir():
            shutil.copytree(source / name, output / name, symlinks=True)
    for name in ('config.json', 'workbench.json', 'projects.json'):
        if (source / name).is_file():
            shutil.copy2(source / name, output / name)
            change(output / name)
    copies = []
    zero_padding = 0
    repaired = 0
    retired = 0
    stores = {}
    indices = []
    for group in ('sessions', 'trash'):
        root = output / group
        for folder in list(root.iterdir()) if root.is_dir() else []:
            if not (folder / 'session.json').is_file():
                continue
            for name in ('session.json', 'config.json', 'snapshots.json', '.state/meta.json'):
                change(folder / name)
            transcript = folder / 'transcript.json'
            if transcript.is_file():
                history = transcript.read_bytes()
                if history != (source / group / folder.name / 'transcript.json').read_bytes():
                    raise RuntimeError('Transcript byte comparison failed')
                if not isinstance(json.loads(history).get('items'), list):
                    raise ValueError('Invalid Freehand transcript')
            journal = folder / 'log' / 'journal.jsonl'
            if journal.is_file():
                lines = []
                raw = journal.read_bytes()
                # A read-only export after an unclean WSL shutdown can contain
                # filesystem zero-fill after the last complete journal entry.
                trimmed = raw.rstrip(b'\0')
                zero_padding += len(raw) - len(trimmed)
                for line in trimmed.decode('utf-8').split('\n'):
                    if not line.strip():
                        lines.append(line)
                        continue
                    row = json.loads(line)
                    data = settings_paths(row)
                    lines.append(json.dumps(data, ensure_ascii=False) if row != data else line)
                journal.write_text('\n'.join(lines) + '\n', encoding='utf-8')
            own = replace_snapshot_repo(folder / 'snapshots.git')
            if own:
                verifier, changed = repair_snapshot_head(own[0])
                repaired += int(changed)
                stores[folder] = verifier
            index = folder / 'snapshots.json'
            if index.is_file():
                indices.append((folder, index))
            copies.append((group, bool(transcript.is_file())))
    if (output / 'snapshots').is_dir():
        for repo in list((output / 'snapshots').iterdir()):
            prepared = replace_snapshot_repo(repo)
            if prepared:
                moved, workdir = prepared
                verifier, changed = repair_snapshot_head(moved)
                repaired += int(changed)
                stores[workdir.resolve()] = verifier
    for folder, index in indices:
        workdir = Path(read(folder / 'config.json')['workdir']).resolve()
        verifier = stores.get(folder) or stores.get(workdir)
        if verifier:
            entries = read(index)
            kept = [e for e in entries if verifier(e.get('commit')) and (not e.get('end') or verifier(e['end']))]
            if kept != entries:
                write(index, kept)
                retired += len(entries) - len(kept)
    os.replace(output, destination)
print(json.dumps({'sessions': sum(kind == 'sessions' for kind, _ in copies),
                  'trashed': sum(kind == 'trash' for kind, _ in copies),
                  'transcripts': sum(flag for _, flag in copies), 'journalZeroPaddingRemoved': zero_padding,
                  'repairedSnapshotStores': repaired, 'unrecoverableCheckpoints': retired,
                  'copiedProviderCredentials': False}))
