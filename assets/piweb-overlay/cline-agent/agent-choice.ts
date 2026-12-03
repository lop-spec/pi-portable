// The default is independent of the composer’s explicit per-session overrides.
type ClassicAgent = "pi" | "cline" | "opencode";
export type AgentChoice = ClassicAgent | "freehand";
export type InstalledAgents = { installed?: boolean; opencode?: boolean; freehand?: boolean };
type Stored = { defaultAgent?: AgentChoice; sessions?: Record<string, ClassicAgent>; classicDefault?: ClassicAgent; freehandApplied?: boolean };

export const DEFAULT_AGENT: ClassicAgent = "opencode";
// v2 automatically pinned every prompt, so its saved entries cannot distinguish overrides.
const KEY = "pi-web:agent-v3";
const CHANGED = "pi-web:agent-choice";
const MAX_SESSIONS = 300;

export function isAgentChoice(value: unknown): value is AgentChoice {
  return value === "freehand" || isClassicAgent(value);
}

function isClassicAgent(value: unknown): value is ClassicAgent {
  return value === "pi" || value === "cline" || value === "opencode";
}

function read(): Stored {
  if (typeof window === "undefined") return {};
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? "{}") as Stored | null) ?? {};
  } catch (error) {
    console.error("[pi-web] agent choice unreadable:", error);
    return {};
  }
}

function save(stored: Stored) {
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch (error) {
    console.error("[pi-web] agent choice not saved:", error);
    return false;
  }
  window.dispatchEvent(new Event(CHANGED));
  return true;
}

export function getDefaultAgent(): AgentChoice {
  const choice = read().defaultAgent;
  return isAgentChoice(choice) ? choice : DEFAULT_AGENT;
}

export function setDefaultAgent(choice: AgentChoice): boolean {
  const stored = read();
  const classicDefault = isClassicAgent(choice) ? choice : isClassicAgent(stored.defaultAgent) ? stored.defaultAgent : stored.classicDefault;
  return save({ ...stored, defaultAgent: choice, classicDefault });
}

export function getAgentOverride(sessionKey?: string): ClassicAgent | undefined {
  const choice = sessionKey ? read().sessions?.[sessionKey] : undefined;
  return isClassicAgent(choice) ? choice : undefined;
}

export function getAgentChoice(sessionKey?: string): ClassicAgent {
  const selected = getDefaultAgent();
  return getAgentOverride(sessionKey) ?? (selected === "freehand" ? read().classicDefault ?? DEFAULT_AGENT : selected);
}

export function setAgentChoice(sessionKey: string | undefined, choice: AgentChoice | undefined): void {
  if (!sessionKey) return;
  const stored = read();
  const sessions = { ...stored.sessions };
  delete sessions[sessionKey];
  if (isClassicAgent(choice)) sessions[sessionKey] = choice;
  const keys = Object.keys(sessions);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SESSIONS))) delete sessions[key];
  save({ ...stored, sessions });
}

// Once the draft has an ID, its explicit choice belongs to that conversation.
export function moveAgentChoice(draftKey: string | null, sessionId: string): void {
  if (!draftKey || draftKey === sessionId) return;
  const stored = read();
  const choice = stored.sessions?.[draftKey];
  if (!isClassicAgent(choice)) return;
  const sessions = { ...stored.sessions };
  delete sessions[draftKey];
  sessions[sessionId] = choice;
  save({ ...stored, sessions });
}

let installed: Promise<InstalledAgents> | undefined;
export function loadInstalledAgents(): Promise<InstalledAgents> {
  installed ??= fetch("/api/cline-agent", { cache: "no-store" })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<InstalledAgents>;
    })
    .then(available => {
      const stored = read();
      if (available.freehand && !stored.freehandApplied) {
        save({ ...stored, classicDefault: getAgentChoice(), defaultAgent: "freehand", freehandApplied: true });
      }
      return available;
    })
    .catch((error) => {
      console.error("[pi-web] agent availability check failed:", error);
      installed = undefined;
      return {};
    });
  return installed;
}

export function agentAvailable(agent: AgentChoice, available: InstalledAgents): boolean {
  if (agent === "freehand") return available.freehand === true;
  return agent === "pi" || (agent === "cline" ? available.installed === true : available.opencode === true);
}

export async function agentForPrompt(sessionId: string): Promise<ClassicAgent> {
  if (getAgentChoice(sessionId) === "pi") return "pi";
  const available = await loadInstalledAgents();
  const choice = getAgentChoice(sessionId);
  return agentAvailable(choice, available) ? choice : "pi";
}

export const FREEHAND_OPEN = "pi-web:freehand-open";
export type FreehandLaunch = { cwd: string | null; fresh: boolean };

export function openFreehand(cwd: string | null, fresh = true) {
  window.dispatchEvent(new CustomEvent<FreehandLaunch>(FREEHAND_OPEN, { detail: { cwd, fresh } }));
}

export async function openDefaultFreehand(cwd: string | null, fresh = true) {
  const available = await loadInstalledAgents();
  if (!available.freehand || getDefaultAgent() !== "freehand") return false;
  openFreehand(cwd, fresh);
  return true;
}

export function subscribeAgentChoice(listener: () => void): () => void {
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", listener);
  };
}
