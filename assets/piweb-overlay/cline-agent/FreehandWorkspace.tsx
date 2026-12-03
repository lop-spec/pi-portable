"use client";

import { useEffect, useRef, useState } from "react";
import { FREEHAND_OPEN, type FreehandLaunch } from "@/lib/portable-agent-choice";

const control = "/__pi_desktop_freehand";
async function switchView(command: { action: "open" | "close" } & Partial<FreehandLaunch>) {
  const res = await fetch(control, { method: "POST", mode: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) });
  const response = await res.json();
  if (!res.ok) throw new Error(response.error || `Freehand HTTP ${res.status}`);
}

export function FreehandWorkspace() {
  const [current, setCurrent] = useState<FreehandLaunch | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const active = useRef<FreehandLaunch | null>(null);
  function open(launch: FreehandLaunch) {
    const call = ++seq.current;
    active.current = launch;
    setCurrent(launch);
    setLoading(true);
    setError("");
    void switchView({ action: "open", ...launch }).catch(reason => {
      if (seq.current === call) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (seq.current === call) setLoading(false); });
  }
  useEffect(() => {
    const listener = (event: Event) => open((event as CustomEvent<FreehandLaunch>).detail);
    window.addEventListener(FREEHAND_OPEN, listener);
    return () => {
      ++seq.current;
      window.removeEventListener(FREEHAND_OPEN, listener);
      if (active.current) {
        active.current = null;
        void switchView({ action: "close" }).catch(() => {});
      }
    };
  }, []);
  if (!current) return null;
  return <section className="pw-freehand-host" aria-label="Freehand 工作台">
    <header className="pw-freehand-bar">
      <button type="button" onClick={() => {
        ++seq.current;
        active.current = null;
        setCurrent(null);
        void switchView({ action: "close" }).catch(() => {});
      }}>返回 Pi Web</button>
      <strong>Freehand</strong>
      {loading && <span role="status">正在启动</span>}
    </header>
    {error && <div className="pw-freehand-error" role="alert"><p>{error}</p><button type="button" onClick={() => open(current)}>重试</button></div>}
  </section>;
}
