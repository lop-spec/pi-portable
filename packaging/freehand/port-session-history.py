"""Apply the session-switch delta to the hash-pinned Freehand wheel."""
import shutil

shutil.copyfile(bundle / 'history-pages.py', package / 'history_pages.py')

# Parse the journal once. Recover legacy truncated text/args on demand: modern records already contain both.
replace('export.py', 'def _args(raw: str, known: dict[str, Any] | None = None)', 'def _args(raw: str, known=None)')
replace('export.py', '    if known and raw in known:\n        return known[raw]',
        '    if known and (saved := known().get(raw)) is not None:\n        return saved')
replace('export.py', 'def timeline(d: Path)', 'def timeline(d: Path, events=None)')
replace('export.py', '    for e in _timeline(d):', '    for e in _timeline(d, events):')
replace('export.py', 'def _timeline(d: Path)', 'def _timeline(d: Path, events=None)')
replace('export.py', '    known = _known_calls(d)\n    for ev in journal(d):',
        '    saved = None\n'
        '    def known():\n'
        '        nonlocal saved\n'
        '        if saved is None:\n'
        '            saved = _known_calls(d)\n'
        '        return saved\n'
        '    for ev in journal(d) if events is None else events:')
replace('export.py', 'whole = known.get(', 'whole = known().get(')

replace('control.py', 'def history(d: Path) -> list[dict[str, Any]]:',
        'def history(d: Path) -> list[dict[str, Any]]:\n    return _history(d)\n\n\n'
        'def history_page(d: Path, before: str | None = None) -> dict[str, Any]:\n'
        '    from freehand.history_pages import page\n'
        '    return page(_history(d, defer_output=True), before, _history_output)\n\n\n'
        '''def _history_output(entry):
    return clip(export.bash_output(entry).rstrip(chr(10)))


'''
        'def _history(d: Path, *, defer_output: bool = False) -> list[dict[str, Any]]:')
replace('control.py', '    for ev in export.journal(d):\n        if ev.get("kind") == "user"',
        '    events = list(export.journal(d))\n    for ev in events:\n        if ev.get("kind") == "user"')
replace('control.py', '    for e in export.timeline(d):\n', '    for e in export.timeline(d, events):\n')
replace('control.py', r'entry.update(output=clip(export.bash_output(e).rstrip("\n")), ok=ok,',
        'entry["_bash" if defer_output else "output"] = e if defer_output else _history_output(e)\n'
        '                entry.update(ok=ok,')
replace('control.py', 'shown = history(self.dir)', 'shown = history_page(self.dir)')
replace('control.py', 'asks = [e for e in shown if', 'asks = [e for e in shown["history"] if')
replace('control.py', '"history": shown, "done": was and not now', '**shown, "done": was and not now')
replace('server.py', 'from freehand.control import IMAGES_MAX, ControlError, Controller, history\n',
        'from freehand.control import IMAGES_MAX, ControlError, Controller, history, history_page\n'
        'from freehand.history_pages import HistoryMoved\n')
replace('server.py', '        elif len(parts) == 3 and parts[:2] == ["api", "sessions"]:\n',
        '        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "history":\n'
        '            c = hub.controller(parts[2])\n'
        '            try:\n'
        '                shown = history_page(c.dir, query.get("before"))\n'
        '            except HistoryMoved:\n'
        '                raise ApiError(409, "Conversation history changed.", "history_moved") from None\n'
        '            self.json(shown if "before" in query else {"state": c.state(), **shown})\n'
        '        elif len(parts) == 3 and parts[:2] == ["api", "sessions"]:\n')

replace('web/app.js', 'async function api(path, body) {\n  const options = body === undefined ? {}',
        'async function api(path, body, signal) {\n  const options = body === undefined ? { signal }')
replace('web/app.js', 'const log = $("log");', 'let log = $("log");')
replace('web/app.js', 'const toBottom = () => {\n', 'const toBottom = () => {\n  if (view.replaying) return;\n')
replace('web/app.js', '  if (stick) toBottom(); else syncLatest();\n  return node;',
        '  if (!view.replaying) { if (stick) toBottom(); else syncLatest(); }\n  return node;')
replace('web/app.js', '      drawHistory(ev.history, atWork(ev.state));',
        '      drawHistory(ev.history, atWork(ev.state), ev.before);')
replace('web/app.js', 'function drawHistory(history, busy = false) {\n  clearTimeout(view.retryTimer);',
        '''// Replay into a detached log, so Markdown, folding and tool rows never trigger per-event layout.
function replayHistory(history, busy = false, older = false) {
  const visible = log;
  const state = older ? { ...view } : null;
  const scratch = el("div");
  log = scratch;
  Object.assign(view, { replaying: true, text: null, tool: null, group: null, editing: null,
    workDescription: "", paced: new Set(), waiting: [], userMessages: new Set(), callNodes: new Set(),
    sent: [], asked: null, clock: 0 });
  if (older) Object.assign(view, { retry: null, state: null, sentPics: null, working: null });
  try {
    const last = history.at(-1);
    const running = busy && last?.type === "tool" && !last.done;
    for (const ev of running ? history.slice(0, -1) : history) show(ev);
    closeBlocks();
    if (running) view.tool = addTool(last.name, last.args);
    if (!busy) { endGroup(); foldTurn(); }
    if (older) scratch.querySelectorAll(".again").forEach((b) => b.remove());
  } finally {
    log = visible;
    view.replaying = false;
    if (older) Object.assign(view, state);
  }
  return scratch;
}

function olderHistory(before) {
  const row = el("div", "note older-history");
  const label = () => document.documentElement.lang.startsWith("zh") ? "更早消息" : "Earlier messages";
  const button = el("button", "btn", label());
  button.type = "button";
  row.append(button);
  const sid = view.session, load = sessionLoad;
  button.addEventListener("click", guard(async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const page = await api(`/api/sessions/${sid}/history?before=${encodeURIComponent(before)}`);
      if (load !== sessionLoad || !row.isConnected) return;
      const chunk = replayHistory(page.history, false, true);
      const anchor = row.nextElementSibling;
      const top = anchor?.getBoundingClientRect().top;
      const next = page.before ? olderHistory(page.before) : null;
      row.replaceWith(...(next ? [next] : []), ...chunk.childNodes);
      if (anchor) log.scrollTop += anchor.getBoundingClientRect().top - top;
      if (next) next.firstElementChild.focus({ preventScroll: true });
      lastScrollTop = log.scrollTop;
      syncLatest();
    } catch (err) {
      if (load !== sessionLoad || !row.isConnected) return;
      if (err.code === "history_moved") { await openSession(sid); return; }
      throw err;
    } finally { button.disabled = false; }
  }));
  return row;
}

function drawHistory(history, busy = false, before = null) {
  clearTimeout(view.retryTimer);''')
replace('web/app.js', '''  log.replaceChildren();
  if (!history.length) { log.append(welcome()); toBottom(); return; }
  const last = history[history.length - 1];
  const running = busy && last.type === "tool" && !last.done;     // opened mid-turn: this command is still going
  view.replaying = true;
  for (const ev of running ? history.slice(0, -1) : history) show(ev);
  closeBlocks();
  if (running) view.tool = addTool(last.name, last.args);
  if (!busy) { endGroup(); foldTurn(); }
  view.replaying = false;
''', '''  if (!history.length) { log.replaceChildren(welcome()); toBottom(); return; }
  const chunk = replayHistory(history, busy);
  log.replaceChildren(...(before ? [olderHistory(before)] : []), ...chunk.childNodes);
''')
replace('web/app.js', '      syncOutbox();\n      settle(foldTurn);', '      if (!view.replaying) syncOutbox();\n      settle(foldTurn);')
replace('web/app.js', 'let sessionReady = null;', 'let sessionReady = null;\nlet sessionRequest = null;')
replace('web/app.js', '  sessionLoad += 1;', '  sessionRequest?.abort();\n  sessionRequest = null;\n  sessionLoad += 1;')
replace('web/app.js', '    data = await api(`/api/sessions/${id}`);',
        '    sessionRequest = new AbortController();\n'
        '    data = await api(`/api/sessions/${id}/history`, undefined, sessionRequest.signal);')
replace('web/app.js', '  drawHistory(data.history, atWork(data.state));', '  drawHistory(data.history, atWork(data.state), data.before);')
replace('web/app.js', '    await loadOverview(project, current).catch(() => { if (current()) drawSessions(); });',
        '    void loadOverview(project, current).catch(() => { if (current()) drawSessions(); });')

# Aborting a superseded GET is a normal browser action. Winsock may report WSAECONNABORTED rather than RESET.
replace('server.py', '        except (BrokenPipeError, ConnectionResetError):',
        '        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):')
