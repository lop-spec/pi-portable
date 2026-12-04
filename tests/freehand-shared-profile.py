"""Exercise the native Freehand kernel with a disposable Pi profile and model."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from freehand import desktop_shared, session
from freehand.runtime.agent import Agent


class LocalModel(BaseHTTPRequestHandler):
    requests = []
    usage = 4000

    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.requests.append(body)
        reply = 'Visible Freehand answer.\n<!-- pi-memory-v1 {"slug":"shared-fixture","type":"project","body":"fixture"} -->'
        chunks = [reply[:30], reply[30:39], reply[39:60], reply[60:]]
        data = []
        for i, part in enumerate(chunks):
            body = {'id': 'fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'fixture', 'choices': [
                {'index': 0, 'delta': {'role': 'assistant', 'content': part}, 'finish_reason': 'stop' if i == len(chunks)-1 else None}]}
            data.append('data: ' + json.dumps(body) + '\n\n')
        data.append('data: '+json.dumps({'choices': [], 'usage': {'prompt_tokens': 100, 'completion_tokens': self.usage, 'total_tokens': self.usage+100}})+chr(10)*2)
        response = (''.join(data) + 'data: [DONE]\n\n').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(response)))
        self.end_headers()
        self.wfile.write(response)


with tempfile.TemporaryDirectory(prefix='freehand-shared-') as tmp, ThreadingHTTPServer(('127.0.0.1', 0), LocalModel) as model:
    root = Path(tmp)
    fh, pi, work = [root / p for p in ('freehand', 'pi', 'untrusted-project')]
    agent = pi / 'data/.pi/agent'
    old_skill = agent / 'skills/should-not-be-imported'
    native_skill = fh / 'skills/native-freehand-skill'
    rules_dir = root / 'shared/rules-ondemand'
    tools_dir = root / 'tools'
    for dir in (fh, pi, work, agent, old_skill, native_skill, rules_dir, tools_dir):
        dir.mkdir(parents=True, exist_ok=True)
    os.environ.update(FREEHAND_HOME=str(fh), FREEHAND_PI_WEB_PROFILE=str(pi))
    node = Path(shutil.which('node.exe')).resolve()
    rules = agent / 'AGENTS.md'
    targets = f'前缀 `{rules_dir.parent.as_posix()}/`。\n- 本机事务工具根：`{tools_dir.as_posix()}`。\n'
    rules.write_text('SHARED_POLICY_A\n' + targets, encoding='utf-8')
    (rules_dir / 'tools-on-demand.md').write_text('ON_DEMAND_BODY_NOT_PRELOADED', encoding='utf-8')
    (tools_dir / 'memory-search.mjs').touch()
    (work / 'AGENTS.md').write_text('UNTRUSTED_LOCAL_POLICY\n', encoding='utf-8')
    (old_skill / 'SKILL.md').write_text('---\nname: should-not-be-imported\n---\n', encoding='utf-8')
    (native_skill / 'SKILL.md').write_text('---\nname: native-freehand-skill\n---\n', encoding='utf-8')
    (pi / 'desktop.json').write_text(json.dumps({'data': str(pi / 'data'), 'node': str(node)}), encoding='utf-8')
    writer = tools_dir / 'memory-maintenance.mjs'
    if len(sys.argv) > 1:
        cli = Path(sys.argv[1]).resolve()
        memory = root / 'memory'
        memory.mkdir()
        source = cli.read_text(encoding='utf-8')
        old = "'C:/Users/lop/.claude/projects/C--Users-lop-Documents/memory'"
        assert source.count(old) == 1
        writer.write_text(source.replace(old, json.dumps(memory.as_posix())), encoding='utf-8')
    else:
        writer.write_text('''import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0,'utf8'));
if (process.argv[2] !== 'settle') process.exit(1);
fs.writeFileSync(input.agentDir + '/writer-called.json', JSON.stringify(input));
console.log(JSON.stringify(input.output === 4000 ? {result:'missing-summary',write:'maintenance',complete:false} : {result:'below-threshold',write:'none'}));
''', encoding='utf-8')
    session.write_settings({'provider': 'openai-chat', 'auth': 'none', 'model': 'fixture', 'session_titles':'off',
                            'api_base': f'http://127.0.0.1:{model.server_port}/v1', 'progress_updates': False})
    test = session.create(work, interactive=True)
    a = Agent(test)
    a.start()
    original = a.prompt
    stream = []
    a.stream_listener = lambda event, data: stream.append(data.get('delta', '')) if event == 'response.output_text.delta' else None
    threading.Thread(target=model.serve_forever, daemon=True).start()
    try:
        a.submit('【测试任务】Test shared profile loading.')
        assert a.prompt == original
        assert ''.join(stream) == 'Visible Freehand answer.'
        assert 'pi-memory-v1' not in a.h.joinpath('transcript.json').read_text(encoding='utf-8')
        first = str(LocalModel.requests[-1]['messages'][0])
        assert 'SHARED_POLICY_A' in first and (rules_dir / 'tools-on-demand.md').as_posix() in first
        assert (tools_dir / 'memory-search.mjs').as_posix() in first and 'ON_DEMAND_BODY_NOT_PRELOADED' not in first
        assert [s['name'] for s in session.skills(work, project=False)] == ['native-freehand-skill']
        assert 'should-not-be-imported' not in first and 'UNTRUSTED_LOCAL_POLICY' not in first
        assert not (agent / 'writer-called.json').exists()
        # Resuming the same test session must keep it excluded and see edits.
        a.h.joinpath('messages.json').write_text('[{"text":"\\u3010\\u6d4b\\u8bd5\\u4efb\\u52a1\\u3011 fixture"}]', encoding='utf-8')
        rules.write_text('SHARED_POLICY_B\n' + targets, encoding='utf-8')
        a.submit('Check the updated prompt for this isolated turn.')
        second = str(LocalModel.requests[-1]['messages'][0])
        assert 'SHARED_POLICY_B' in second and 'SHARED_POLICY_A' not in second
        assert not (agent / 'writer-called.json').exists()
        memory_record = agent/'data/.lop-memory-maintenance.md'
        assert not memory_record.exists()
        LocalModel.usage = 3999
        below = Agent(session.create(work, interactive=True)); below.start(); below.submit('A regular short request.')
        assert not memory_record.exists() and 'shared_memory' not in (below.h/'log/journal.jsonl').read_text('utf-8')
        if len(sys.argv) == 1:
            input = json.loads((agent/'writer-called.json').read_text('utf-8'))
            assert input['output'] == 3999 and input['final'].startswith('<!-- pi-memory-v1 ')
        LocalModel.usage = 4000
        above = Agent(session.create(work, interactive=True)); above.start(); above.submit('A regular long request.')
        records = [json.loads(l) for l in (above.h/'log/journal.jsonl').read_text('utf-8').splitlines()]
        row, = [x for x in records if x.get('kind') == 'shared_memory']
        assert row['output'] == 4000 and row['write'] == 'maintenance'
        if len(sys.argv) > 1:
            assert '4000' in memory_record.read_text('utf-8') and not list(memory.iterdir())
        else:
            assert json.loads((agent/'writer-called.json').read_text('utf-8'))['output'] == 4000
        # The web transport keeps official usage unknown and supplies an independently tokenized count.
        web = desktop_shared.Turn(desktop_shared.Sources(agent, node), 'ordinary request', 'ordinary request', writer)
        web.clean('first returned content', [], {'output_tokens': 0, 'memory_output_tokens': 3999, 'memory_output_token_source': 'o200k_base'})
        assert web.output == 3999
        _, draft = web.clean('Visible answer.' + chr(10) + '<!-- pi-memory-v1 {"reviewed":true} -->', [],
                             {'output_tokens': 0, 'memory_output_tokens': 1, 'memory_output_token_source': 'o200k_base'})
        assert web.output == 4000 and web.output_source == 'returned-content-o200k-base'
        if len(sys.argv) > 1:
            web.commit(above, draft)
            last = json.loads((above.h/'log/journal.jsonl').read_text('utf-8').splitlines()[-1])
            assert last['result'] == 'reviewed' and last['complete'] and last['output'] == 4000
            assert last['output_source'] == 'returned-content-o200k-base'
    finally:
        model.shutdown()
print('PASS live rules and on-demand CLI paths, reload, native skill isolation and shared memory dispatch')
