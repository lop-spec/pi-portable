"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DEFAULT_AGENT, agentAvailable, getAgentChoice, getAgentOverride, setAgentChoice, openFreehand, loadInstalledAgents, subscribeAgentChoice, type AgentChoice, type InstalledAgents } from "@/lib/portable-agent-choice";

const AGENTS: Array<{ id: AgentChoice; label: string; hint: string }> = [
  { id: "pi", label: "Pi", hint: "Pi 的提示词与工具" },
  { id: "cline", label: "Cline", hint: "Cline 的提示词与工具；模型、会话与扩展工具不变，下一条消息生效" },
  { id: "opencode", label: "OpenCode", hint: "OpenCode 精简模式；下一条消息生效" },
];
const FREEHAND = { id: "freehand", label: "Freehand", hint: "打开原版 Freehand 工作台" } as const;
const MENU_WIDTH = 200;
const MENU_INSET = 8;

const ChevronIcon = () => <svg className="pw-composer-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>;
const CheckIcon = () => <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>;

/** Agent for the next prompt. A manual choice only affects this conversation. */
export function PortableAgentSwitch({ sessionKey, cwd }: { sessionKey?: string; cwd?: string | null }) {
  const [available, setAvailable] = useState<InstalledAgents>({});
  const [menuRight, setMenuRight] = useState<number | null>(null);
  const open = menuRight !== null;
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    void loadInstalledAgents().then((value) => { if (current) setAvailable(value); });
    return () => { current = false; };
  }, []);
  useEffect(() => {
    if (!open) return;
    const closeOnOutside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setMenuRight(null);
    };
    document.addEventListener("mousedown", closeOnOutside);
    return () => document.removeEventListener("mousedown", closeOnOutside);
  }, [open]);
  const choice = useSyncExternalStore(subscribeAgentChoice, () => getAgentChoice(sessionKey), () => DEFAULT_AGENT);
  const override = useSyncExternalStore(subscribeAgentChoice, () => getAgentOverride(sessionKey), () => undefined);
  if (!sessionKey || (!available.installed && !available.opencode && !available.freehand)) return null;
  const agents = [...AGENTS, FREEHAND].filter(({ id }) => agentAvailable(id, available));
  const selected = agents.find(({ id }) => id === choice) ?? AGENTS[0];
  return (
    <div
      ref={rootRef}
      className="pw-composer-dropdown"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setMenuRight(null);
        rootRef.current?.querySelector<HTMLElement>("button")?.focus();
      }}
    >
      <button
        type="button"
        className="pw-composer-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Agent"
        title={selected.hint}
        onClick={(event) => {
          const { right } = event.currentTarget.getBoundingClientRect();
          setMenuRight(open ? null : Math.min(0, right - MENU_WIDTH - MENU_INSET));
        }}
      >
        <span className="pw-composer-chip-text">{selected.label}</span>
        <ChevronIcon />
      </button>
      {menuRight !== null && (
        <div
          className="pw-menu pw-menu--up pw-composer-menu"
          role="menu"
          aria-label="Agent"
          style={{ position: "absolute", bottom: "calc(100% + 6px)", right: menuRight, width: MENU_WIDTH }}
        >
          <button type="button" role="menuitemradio" aria-checked={!override} className="pw-menu-item"
            onClick={() => { setMenuRight(null); setAgentChoice(sessionKey, undefined); }}>
            <span className="pw-menu-check">{!override && <CheckIcon />}</span>
            <span className="pw-menu-label">跟随默认</span>
          </button>
          {agents.map(({ id, label, hint }) => (
            <button
              key={id}
              type="button"
              role="menuitemradio"
              aria-checked={override === id}
              className="pw-menu-item"
              title={hint}
              data-pi-agent={id}
              onClick={() => {
                setMenuRight(null);
                if (id === "freehand") openFreehand(cwd ?? null);
                else setAgentChoice(sessionKey, id);
              }}
            >
              <span className="pw-menu-check">{override === id && <CheckIcon />}</span>
              <span className="pw-menu-label">{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
