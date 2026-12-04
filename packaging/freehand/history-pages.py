"""Page conversation history without opening any output files outside the requested page."""
import hashlib
import json


TARGET = 64
MAX_EVENTS = 96


class HistoryMoved(ValueError):
    """The conversation was rewound or changed while the reader was paging."""


def cursor(rows, index):
    # Use the first event on the visible page as the anchor; appending later events doesn't invalidate it.
    row = {k: v for k, v in rows[index].items() if k != '_bash'}
    raw = json.dumps(row, ensure_ascii=False, sort_keys=True).encode('utf-8')
    return f'{index}-{hashlib.sha256(raw).hexdigest()[:24]}'


def page(rows, before, output):
    end = len(rows)
    if before is not None:
        try:
            end = int(before.split('-', 1)[0])
            if not 0 < end < len(rows) or cursor(rows, end) != before:
                raise ValueError
        except ValueError:
            raise HistoryMoved from None
    start = max(0, end - TARGET)
    if start:
        # Prefer whole turns. A long single turn is still bounded and the preceding part remains readable.
        for i in range(start, max(1, end - MAX_EVENTS) - 1, -1):
            if rows[i]['type'] == 'user' and not rows[i].get('queued'):
                start = i
                break
    shown = []
    for entry in rows[start:end]:
        if '_bash' in entry:
            entry = {**entry, 'output': output(entry['_bash'])}
            del entry['_bash']
        shown.append(entry)
    return {'history': shown, 'before': cursor(rows, start) if start else None}
