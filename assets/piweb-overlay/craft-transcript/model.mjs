// 保留 Pi 执行记录，进展列表使用助手正文。
export function toolState(result, live, end) {
  if (!result) return live ? 'running' : end?.status === 'stopped' ? 'stopped' : 'unknown';
  const d = result.details;
  if (result.isError || (typeof d?.exitCode === 'number' && d.exitCode !== 0) || d?.status === 'error' || d?.status === 'failed') return 'error';
  return 'completed';
}

export function projectCraftTurn(entries, toolResults, live = false, end) {
  const activities = [], responses = [], nodes = [];
  for (const entry of entries) {
    if (entry.kind !== 'assistant') { nodes.push(entry); continue; }
    entry.message.content.forEach((block, index) => {
      if (block.type === 'thinking') return;
      const base = { id: `${entry.entryId ?? entry.key}:${index}`, entryId: entry.entryId, block, timestamp: entry.message.timestamp };
      if (block.type === 'toolCall') {
        const result = toolResults.get(block.toolCallId);
        activities.push({ ...base, id: block.toolCallId, type: 'tool', result, name: '', status: toolState(result, live, end), streaming: entry.streaming });
      } else if (block.type === 'text' && block.text.trim()) activities.push({ ...base, type: 'intermediate', status: 'completed', name: block.text.replace(/\s+/g, ' ') });
    });
  }
  if (live) {
    let i = activities.length;
    while (i > 0 && activities[i - 1].type === 'intermediate') i--;
    for (let j = i; j < activities.length; j++) responses.push(activities[j]);
    activities.length = i;
  }
  const phases = groupPhases(activities, live, end);
  const visiblePhases = [], visibleActivities = [];
  for (const phase of phases) {
    const items = phase.items.filter(item => item.type === 'intermediate');
    visibleActivities.push(...items);
    // 执行状态保留在阶段标题；工具内容不生成用户可见进展。
    visiblePhases.push({ id: phase.id, name: phase.name, status: phase.status, items });
  }
  return { activities, phases, visiblePhases, visibleActivities, responses, nodes, failedCount: activities.filter(a => a.status === 'error').length };
}

export function groupPhases(activities, live = false, end) {
  const phases = [];
  let current;
  for (const activity of activities) {
    const marker = activity.type === 'tool' && typeof activity.block.input?._phase === 'string' ? activity.block.input._phase.replace(/\s+/g, ' ').trim() : '';
    if (marker && current?.name !== marker) {
      if (current?.fallback && current.items.every(item => item.type === 'intermediate')) {
        current.name = marker; current.fallback = false;
      } else {
        current = { id: activity.id, name: marker, items: [], fallback: false };
        phases.push(current);
      }
    }
    if (!current) {
      current = { id: activity.id, name: '处理这项任务', items: [], fallback: true };
      phases.push(current);
    }
    current.items.push(activity);
  }
  return phases.map((phase, index) => {
    const tools = phase.items.filter(item => item.type === 'tool');
    const last = index === phases.length - 1;
    const missing = tools.filter(item => !item.result);
    const errors = tools.filter(item => item.status === 'error').length;
    const waiting = live && missing.some(item => item.block.toolName === 'AskUserQuestion');
    const status = waiting ? 'waiting' : live && (last || missing.length) ? 'running'
      : last && end?.status === 'error' ? 'blocked' : last && end?.status === 'stopped' ? 'stopped'
      : (last && end?.status === 'unknown') || missing.length ? 'unknown' : errors ? 'finished' : 'completed';
    return { ...phase, status, errors, toolCount: tools.length };
  });
}
