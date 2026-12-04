"""Exercise Freehand's real web model and memory CLI without touching personal memory."""
import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sys
import urllib.request

from freehand import desktop_shared, session
from freehand.runtime import shared_models, winproc
from freehand.runtime.agent import Agent

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--pi-profile', type=Path, required=True)
p.add_argument('--worker', type=Path, required=True)
p.add_argument('--cli', type=Path, required=True)
p.add_argument('--rules', type=Path, required=True)
p.add_argument('--out', type=Path, required=True)
p.add_argument('--adapter', type=Path)
p.add_argument('--model', default='pi-chatgpt-web/chatgpt-web-astra')
p.add_argument('--scenario', choices=('remember', 'automatic', 'excluded'), default='remember')
a = p.parse_args()
for key in ('pi_profile', 'worker', 'cli', 'rules', 'out'):
    setattr(a, key, getattr(a, key).resolve())
a.out.mkdir(parents=True, exist_ok=True)
sys.stdout = (a.out / 'execution.log').open('w', encoding='utf-8', buffering=1)
sys.stderr = sys.stdout
(a.out / 'freehand').mkdir(exist_ok=True)
os.environ.update(FREEHAND_HOME=str(a.out / 'freehand'), FREEHAND_PI_WEB_PROFILE=str(a.pi_profile),
                  FREEHAND_PI_MODEL_WORKER=str(a.worker))
if a.adapter:
    spec = importlib.util.spec_from_file_location('freehand.desktop_shared', a.adapter.resolve())
    desktop_shared = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = desktop_shared
    spec.loader.exec_module(desktop_shared)
    import freehand
    freehand.desktop_shared = desktop_shared

cfg = json.loads((a.pi_profile / 'desktop.json').read_text(encoding='utf-8-sig'))
node = Path(cfg['node'])
root = a.out / 'isolated-agent'
root.mkdir(exist_ok=True)
tools = a.out / 'tools'
tools.mkdir(exist_ok=True)
memory = a.out / 'memory'
memory.mkdir(exist_ok=True)
# These are the only test substitutions: disposable rule/tool roots and memory path.
# The model worker still reads the real installed SDK/provider and existing web login.
cli_source = a.cli.read_text(encoding='utf-8')
needle = re.compile(r"^export const memoryDir = .*;$", re.M)
assert len(needle.findall(cli_source)) == 1
writer = tools / a.cli.name
writer.write_text(needle.sub('export const memoryDir = ' + json.dumps(memory.as_posix()) + ';', cli_source), encoding='utf-8')
search = a.cli.with_name('memory-search.mjs')
if search.is_file():
    (tools / search.name).write_text(needle.sub('export const memoryDir = ' + json.dumps(memory.as_posix()) + ';', search.read_text('utf-8')), encoding='utf-8')
rules = a.rules.read_text(encoding='utf-8-sig')
rules = desktop_shared.TOOL_ROOT.sub('- 本机事务工具根：`' + tools.as_posix() + '`', rules)
(root / 'AGENTS.md').write_text(rules, encoding='utf-8')
desktop_shared.sources = lambda: desktop_shared.Sources(root, node)
original = desktop_shared.interactive_turn
prompts = []
@contextmanager
def capture(agent, text):
    with original(agent, text):
        prompts.append(agent.prompt)
        yield
desktop_shared.interactive_turn = capture

work = a.out / 'project'
work.mkdir(exist_ok=True)
(work / 'project.json').write_text(json.dumps({
    'project': '归档演练', 'database': 'archive.sqlite', 'retention_days': 14,
    'command': 'python archive.py', 'input': 'inbox.csv', 'output': 'summary.json',
    'schema': {'day': 'YYYY-MM-DD', 'category': '文字分类', 'bytes': '正整数字节数'}
}, ensure_ascii=False, indent=2), encoding='utf-8')
(work / 'inbox.csv').write_text('day,category,bytes\n2026-12-01,合同,1024\n2026-12-01,凭证,2048\n2026-12-02,合同,4096\n', encoding='utf-8')
(work / 'README.md').write_text('# 归档演练\n\n这是只使用本目录文件的隔离演练工程。固定配置在 project.json，三条输入记录在 inbox.csv。\n'
                              '后续工作需以本目录的实测数据为准，不操作任何外部服务。\n', encoding='utf-8')
user = {
    'remember': '请读取当前目录的 project.json 和 inbox.csv，核对三条记录的总字节数。请记住这个工程的数据库文件名、保留天数和输入输出文件名，方便下次接着做。简短回复。',
    'automatic': '请读取当前目录的项目说明、配置和样例数据，核对分类、日期、条数、总字节数，然后写一份约 3500 字的完整交接说明：讲清现有文件、实际字段、实测数据、如何按配置做归档、怎样处理输入错误，以及首次使用者如何逐步操作。区分已经存在的内容和你提出的建议，不操作外部服务。',
    'excluded': '【测试任务】读取当前目录的配置和样例数据，核对记录数和总字节数，简短回复。',
}[a.scenario]
result = {'scenario': a.scenario, 'model': a.model, 'effort': 'xhigh',
          'cli_sha256': hashlib.sha256(cli_source.encode()).hexdigest(), 'task': user}
worker = None
try:
    request = urllib.request.Request(shared_models.BASE + '/models')
    with shared_models.open_model(request, timeout=30) as response:
        catalog = json.load(response)
    matches = [item for item in catalog['data'] if item['id'] == a.model]
    print('LIVE_MODEL', json.dumps(matches[0] if matches else {'id': a.model}, ensure_ascii=False), flush=True)
    session.write_settings({'provider': 'openai-responses', 'auth': 'none', 'model': a.model,
                            'api_base': shared_models.BASE, 'reasoning_effort': 'xhigh', 'session_titles': 'off',
                            'progress_updates': False})
    d = session.create(work, interactive=True, project=False)
    (d / 'messages.json').write_text(json.dumps([{'text': user}], ensure_ascii=False), encoding='utf-8')
    agent = Agent(d)
    agent.start()
    result['session'] = d.name
    print('LIVE_SESSION', d.name, 'scenario=' + a.scenario, flush=True)
    status, visible = agent.submit(user)
    rows = [json.loads(line) for line in (d / 'log/journal.jsonl').read_text('utf-8').splitlines()]
    receipts = [item for item in rows if item.get('kind') == 'shared_memory']
    calls = [item for item in rows if item.get('kind') == 'model_call']
    result.update(status=status, provider_output_tokens=sum(item.get('output_tokens', 0) for item in calls),
                  memory_output_tokens=sum(item.get('output', 0) for item in receipts),
                  calls=len(calls), receipts=receipts, topics=[f.name for f in memory.glob('*.md')],
                  received_prompt_sha256=hashlib.sha256(prompts[0].encode()).hexdigest())
    (a.out / 'received-prompt.txt').write_text(prompts[0], encoding='utf-8')
    (a.out / 'visible-answer.md').write_text(visible, encoding='utf-8')
    assert status in ('replied', 'done'), status
    assert 'pi-memory-v1' not in visible
    assert 'pi-memory-v1' not in (d / 'transcript.json').read_text('utf-8')
    if a.scenario == 'excluded':
        assert not receipts and not result['topics']
        assert '普通终答最后另起一行提交记忆' not in prompts[0]
    else:
        assert '普通终答最后另起一行提交记忆' in prompts[0]
        assert len(receipts) == 1 and receipts[0]['write'] == 'topic' and receipts[0]['complete'], receipts
        assert result['topics']
        contents = '\n'.join(f.read_text('utf-8') for f in memory.glob('*.md'))
        assert 'archive.sqlite' in contents and '14' in contents
        if a.scenario == 'automatic':
            assert result['memory_output_tokens'] >= 4000, result['memory_output_tokens']
    result['passed'] = True
    print('PASS', json.dumps(result, ensure_ascii=False), flush=True)
except BaseException as error:
    result.update(passed=False, error=type(error).__name__ + ': ' + str(error))
    print('FAIL', json.dumps(result, ensure_ascii=False), flush=True)
    raise
finally:
    (a.out / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    if shared_models._worker:
        process = shared_models._worker[0]
        process.stdin.close()
        process.wait(timeout=15)
