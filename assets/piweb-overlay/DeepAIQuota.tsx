"use client";
import { useEffect, useState } from 'react';
import { deepAIModelQuota, deepAIProviderQuota } from '@/lib/deepai-quota.mjs';

type Usage = { signedIn?: boolean; balance?: string | null; stale?: boolean; error?: string | null; models?: Record<string, { perRequest: string | null; perSecond?: string | null }> };
export function useDeepAIQuota(enabled: boolean) {
  const [usage, setUsage] = useState<Usage | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const reply = await fetch('/__pi_deepai_usage', { cache: 'no-store', signal: controller.signal });
        if (!reply.ok) throw new Error('DeepAI balance unavailable');
        const data = await reply.json();
        if (active) setUsage(data);
      } catch {
        if (active) setUsage(current => ({ ...current, stale: true, error: '余额查询失败' }));
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { active = false; controller.abort(); window.removeEventListener('focus', refresh); };
  }, [enabled]);
  return usage;
}
const style = { color: 'var(--text-dim)', fontSize: 12, fontWeight: 400, whiteSpace: 'nowrap' as const, flexShrink: 0, textTransform: 'none' as const, fontVariantNumeric: 'tabular-nums' as const };
export function DeepAIProviderQuota({ usage }: { usage: Usage | null }) {
  const label = deepAIProviderQuota(usage);
  return <span data-deepai-balance title={label.title} style={{ ...style, marginLeft: 8 }}>{label.text}</span>;
}
export function DeepAIModelQuota({ usage, id }: { usage: Usage | null; id: string }) {
  const label = deepAIModelQuota(usage, id);
  return <span data-deepai-cost={id} title={label.title} style={{ ...style, marginLeft: 10 }}>{label.text}</span>;
}
