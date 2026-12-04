"""The complete journal is unchanged; the interactive route only reads output for its selected page."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from freehand import control, export
from freehand.history_pages import HistoryMoved, MAX_EVENTS


def fixture_events():
    for i in range(80):
        yield {'kind': 'user', 'text': f'question {i}', 'ts': 4 * i}
        yield {'kind': 'tool_call', 'tool': 'bash', 'args': json.dumps({'command': f'echo {i}'})}
        yield {'kind': 'tool_result', 'tool': 'bash', 'ts': 4 * i + 1, 'exit_code': 0}
        yield {'kind': 'assistant', 'text': f'answer {i}', 'ts': 4 * i + 2}
        yield {'kind': 'turn_end', 'status': 'replied', 'ts': 4 * i + 3}


with TemporaryDirectory(prefix='freehand-history-') as tmp:
    session = Path(tmp)
    (session / 'log').mkdir()
    journal = session / 'log' / 'journal.jsonl'
    events = list(fixture_events())

    def write(items):
        journal.write_text(''.join(json.dumps(x) + '\n' for x in items), encoding='utf-8')

    write(events)
    with patch.object(export, '_known_calls', side_effect=AssertionError('read active transcript unnecessarily')):
        with patch.object(export, 'bash_output', side_effect=lambda e: e['args']['command']) as outputs:
            newest = control.history_page(session)
            assert len(newest['history']) <= MAX_EVENTS and newest['before']
            assert outputs.call_count == sum(x['type'] == 'tool' for x in newest['history']) < 80
            assert newest['history'][-2]['text'] == 'answer 79'
            assert newest['history'][0]['type'] == 'user'
            suffix = newest['history']
            before = newest['before']
            while before:
                older = control.history_page(session, before)
                assert len(older['history']) <= MAX_EVENTS
                suffix = older['history'] + suffix
                before = older['before']
            assert suffix == control.history(session)
            assert [e['n'] for e in suffix if e['type'] == 'user'] == list(range(80))
            write([*events, {'kind': 'assistant', 'text': 'appended'}])
            assert control.history_page(session, newest['before'])['history'][-1]['type'] == 'turn_end'
            write([*events, {'kind': 'rewind', 'users': 2}])
            try:
                control.history_page(session, newest['before'])
            except HistoryMoved:
                pass
            else:
                raise AssertionError('A stale anchor survived a rewind')
            assert len(control.history_page(session)['history']) == 8
    # Old journals can refer to clipped replies: lazy lookup must still recover the original text.
    original = 'X' * 5000
    (session / 'transcript.json').write_text(json.dumps({'items': [
        {'role': 'assistant', 'content': [{'text': original}]}]}), encoding='utf-8')
    write([{'kind': 'assistant', 'text': original[:4000]}])
    assert control.history_page(session)['history'][0]['text'] == original
print('PASS bounded history, delayed tool output, complete pagination, append/rewind and legacy transcript recovery')
