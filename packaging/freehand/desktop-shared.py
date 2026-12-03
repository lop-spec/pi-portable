"""Read the same local profile as Pi without loading its tools or altering Freehand's session prompt on disk."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
from typing import Any

from freehand.runtime import winproc

VIEW = '<!-- pi-memory-v1 '
SEP = '\n' + VIEW
TEST = '【测试任务】'
TOOL_ROOT = re.compile(r'^- 本机事务工具根：[ \t]*`([^`]+)`', re.M)
RULE_FILES = ('AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD')


def profile_path() -> Path | None:
    value = os.environ.get('FREEHAND_PI_WEB_PROFILE')
    return Path(value) / 'desktop.json' if value and Path(value).is_absolute() else None


@dataclass(frozen=True)
class Sources:
    agent: Path
    node: Path
    writer: Path | None

    def rule_file(self) -> Path | None:
        return next((self.agent / name for name in RULE_FILES if (self.agent / name).is_file()), None)


def sources() -> Sources | None:
    profile = profile_path()
    if profile is None:
        return None
    try:
        value = json.loads(profile.read_text(encoding='utf-8-sig'))
        data, node = Path(value['data']), Path(value['node'])
        if not data.is_absolute() or not node.is_absolute():
            return None
    except (OSError, ValueError, KeyError, TypeError):
        return None
    worker = os.environ.get('FREEHAND_PI_MODEL_WORKER')
    writer = Path(worker).with_name('shared-memory.mjs') if worker and Path(worker).is_absolute() else None
    return Sources(data / '.pi' / 'agent', node, writer)


def skill_roots() -> list[Path]:
    shared = sources()
    if shared is None:
        return []
    path = shared.rule_file()
    canonical = path.resolve() if path else None
    personal = canonical.parent.parent if canonical and canonical.parent.name.lower() in ('.claude', '.agents') else Path.home()
    return [personal / '.claude' / 'skills', personal / '.agents' / 'skills', shared.agent / 'skills']


def _user_text(text: str) -> str:
    if text.startswith('<context>\n') and '</context>\n\n' in text:
        return text.split('</context>\n\n', 1)[1]
    return text


def _first_text(agent, otherwise: str) -> str:
    try:
        rows = json.loads((agent.h / 'messages.json').read_text(encoding='utf-8'))
        first = rows[0]['text'] if rows else otherwise
        return first if isinstance(first, str) else otherwise
    except (OSError, ValueError, TypeError, KeyError, IndexError):
        return otherwise


def _normal(text: str) -> bool:
    return bool(text.strip()) and not text.lstrip().startswith((TEST, '<scheduled-task'))


def _marker(text: str) -> int:
    return 0 if text.startswith(VIEW) else text.find(SEP)


class Turn:
    def __init__(self, shared, first, user):
        self.shared, self.first, self.user = shared, first, user
        writer_source = shared.agent / 'extensions' / 'lop-memory-inject.ts'
        self.writable = bool(shared.writer and shared.writer.is_file() and shared.node.is_file() and writer_source.is_file()
                             and _normal(first) and _normal(user))
        self.reset()

    def reset(self):
        self.pending, self.hidden, self.at_start = '', False, True

    def visible_delta(self, chunk: str) -> str:
        if self.hidden:
            return ''
        self.pending += chunk
        mark = _marker(self.pending) if self.at_start else self.pending.find(SEP)
        if mark >= 0:
            shown, self.pending = self.pending[:mark], ''
            self.hidden = True
            return shown
        # Hold only a possible prefix, not the answer or each streamed line.
        n = max((i for i in range(1, min(len(SEP) - 1, len(self.pending)) + 1)
                 if self.pending.endswith(SEP[:i])), default=0)
        if self.at_start and VIEW.startswith(self.pending):
            return ''
        shown, self.pending = self.pending[:-n] if n else self.pending, self.pending[-n:] if n else ''
        if shown:
            self.at_start = False
        return shown

    def tail(self) -> str:
        tail, self.pending = self.pending, ''
        return tail

    def clean(self, reply: str, items: list[dict[str, Any]]) -> tuple[str, str]:
        if (cut := _marker(reply)) < 0:
            return reply, ''
        visible, trailer = reply[:cut].rstrip(), reply[cut:].lstrip()
        remaining = len(visible)

        def trim(value):
            nonlocal remaining
            part = value[:remaining]
            remaining -= len(part)
            return part

        for item in items:
            if item.get('role') != 'assistant':
                continue
            content = item.get('content')
            if isinstance(content, str):
                item['content'] = trim(content)
            elif isinstance(content, list):
                for part in content:
                    if part.get('type') in ('output_text', 'text') and isinstance(part.get('text'), str):
                        part['text'] = trim(part['text'])
        return visible, trailer

    def commit(self, agent, trailer: str) -> None:
        if not self.writable or not trailer or agent._cancel.is_set() or len(trailer) > 8_000:
            return
        try:
            record = winproc.run([str(self.shared.node), str(self.shared.writer), str(self.shared.agent)],
                                 input=json.dumps({'final': trailer, 'firstMessage': self.first,
                                                   'lastMessage': self.user, 'id': agent.h.name}),
                                 encoding='utf-8', capture_output=True, timeout=8, check=True)
            result = json.loads(record.stdout)
            outcome = result.get('result')
            agent.journal('shared_memory', result=outcome if isinstance(outcome, str) and
                          re.fullmatch(r'[a-z-]{1,64}', outcome) else 'invalid-receipt', wrote=result.get('write') == 'topic')
        except (subprocess.SubprocessError, OSError, ValueError, AttributeError):
            agent.journal('shared_memory', result='writer-unavailable', wrote=False)


@contextmanager
def interactive_turn(agent, text):
    shared = sources()
    if shared is None:
        yield
        return
    from freehand import session

    path = shared.rule_file()
    rules = path.read_text(encoding='utf-8-sig') if path else ''
    if path and session.user_file() and path.resolve() == session.user_file().resolve():
        rules = ''  # the user's Freehand AGENTS.md already points to the same source
    original = agent.prompt
    user = _user_text(text)
    turn = Turn(shared, _first_text(agent, user), user)
    cwd = Path(agent.cfg.get('workdir') or Path.cwd())
    listed = session.skills(cwd, project=agent.cfg.get('project_instructions', True) is not False)
    parts = []
    if rules.strip():
        parts.append(f'<shared_user_rules path="{path.as_posix()}">\n{rules.strip()}\n</shared_user_rules>')
        parts.append('共用规则按原路径查阅；按需规则只在任务匹配时从正本读取。明确限定 Pi、Claude 或其插件的条款不套给 Freehand；不假称这些工具可用。')
    if listed:
        rows = '\n'.join(f"- {s['name']}: {s['description']} ({Path(s['path']).as_posix()})" for s in listed)
        parts.append(f'<skills>\n任务匹配时从所列路径读 SKILL.md，引用的相对路径以该文件目录为基准。\n{rows}\n</skills>')
    if (match := TOOL_ROOT.search(rules)):
        script = Path(match[1]) / 'memory-search.mjs'
        if script.is_absolute() and script.is_file():
            command = f'{shlex.quote(shared.node.as_posix())} {shlex.quote(script.as_posix())}'
            parts.append(f'按共用规则先查现场。确需查文件记忆时，通过 Bash 用 `{command} --titles` 或 `{command} "短标题"`；已知文件直接定位。')
    if turn.writable:
        parts.append('有已经证实、值得下次续办共享的新项目事实或资料入口时，在普通终答最后另起一行提交：'
                     '<!-- pi-memory-v1 {"slug":"已有文件名去掉.md","type":"project","body":"事实"} -->。'
                     '优先更正旧主题（`replace` 为唯一旧句）；新主题用小写连字符文件名、唯一短标题 `title`（最多10字）、摘要 `hook`（最多125字）；资料入口用 `reference`。'
                     '不保存临时进度、个人画像、凭据、原始工具输出，不把旧记忆当作授权。没有新事实就不写，不直接编辑记忆文件。')
    agent.prompt = original + ('\n\n' + '\n\n'.join(parts) if parts else '')
    agent._desktop_turn = turn
    try:
        yield
    finally:
        agent.prompt = original
        agent._desktop_turn = None
