// Final source integration for global defaults and per-session deliverables.
export function integrateSessionExperience({get,set,change,prepend,template}) {
  change('hooks/useAgentSession.ts', '    const modelCwd = newSessionCwd ?? session?.cwd ?? "";', '    const modelCwd = newSessionCwd ?? session?.cwd ?? "";\n    if (!modelCwd) return; // The early composer has no workspace yet, not the server cwd.');
  for (const [target,source] of [
    ['components/DefaultSessionSettings.tsx','DefaultSessionSettings.tsx'],
    ['components/SessionArtifacts.tsx','SessionArtifacts.tsx'],
    ['app/session-experience.css','session-experience.css'],
    ['lib/session-artifacts.mjs','session-artifacts.mjs'],
    ['lib/artifacts-popover-placement.mjs','popover-placement.mjs'],
    ['lib/session-defaults-store.mjs','defaults-store.mjs'],
    ['app/api/session-defaults/route.ts','defaults-route.ts'],
    ['app/api/sessions/[id]/artifacts/route.ts','artifacts-route.ts'],
  ]) set(target,template('session-experience/'+source));

  const settings='components/SettingsPanel.tsx';
  prepend(settings,'import { DefaultSessionSettings } from "./DefaultSessionSettings";\n');
  change(settings,'function GeneralSettings({ sessionId, onSessionReloaded, quoteSelectionEnabled, onQuoteSelectionChange }: Pick<Props, "sessionId" | "onSessionReloaded" | "quoteSelectionEnabled" | "onQuoteSelectionChange">)',
    'function GeneralSettings({ cwd, sessionId, onSessionReloaded, quoteSelectionEnabled, onQuoteSelectionChange }: Pick<Props, "cwd" | "sessionId" | "onSessionReloaded" | "quoteSelectionEnabled" | "onQuoteSelectionChange">)');
  change(settings,'      <AutoArchiveSetting />','      <DefaultSessionSettings cwd={cwd} />\n      <AutoArchiveSetting />');
  change(settings,'<GeneralSettings sessionId={sessionId}', '<GeneralSettings cwd={cwd} sessionId={sessionId}');

  const app='components/AppShell.tsx';
  prepend(app,'import { SessionArtifacts } from "./SessionArtifacts";\n');
  const src=get(app), start=src.indexOf('  const renderChatToolbarActions = (mobile: boolean) => {');
  const open=src.indexOf('      <div className={mobile ? "pw-tb-actions is-mobile" : "pw-tb-actions"}>',start);
  const keep=src.indexOf('        {hasSubagentSessions && (',open);
  const sys=src.indexOf('        <button\n          ref={systemBtnRef}',keep);
  const end=src.indexOf('      </div>\n    );\n  };',sys);
  if([start,open,keep,sys,end].some(n=>n<0))throw new Error('Toolbar anchors missing; zero writes');
  const header='      <div className={mobile ? "pw-tb-actions is-mobile" : "pw-tb-actions"}>';
  const next=src.slice(0,open)+header+'\n        <SessionArtifacts sessionId={selectedSession?.id ?? null} onOpenFile={handleOpenLinkedFile} mobile={mobile} />\n'+src.slice(keep,sys)+src.slice(end);
  set(app,next);

  const names='lib/tool-names.ts';
  change(names,'  return name === "edit" ||','  return name === "edit" || name === "editor" || name.endsWith(".editor") || name.endsWith("_editor") ||');

  change('lib/rpc-manager.ts', 'return { id: model.id, provider: model.provider };', 'return { id: model.id, provider: model.provider, thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off", activeLeafId: this.inner.sessionManager.getLeafId() };');
  change('hooks/useAgentSession.ts', '  const [modelError, setModelError] = useState<string | null>(null);', '  const [modelError, setModelError] = useState<string | null>(null);\n  const [modelsLoading, setModelsLoading] = useState(true);');
  change('hooks/useAgentSession.ts', '    const modelsUrl = (modelCwd ?', '    setModelsLoading(true);\n    try {\n    const modelsUrl = (modelCwd ?');
  change('hooks/useAgentSession.ts', '      signal?.throwIfAborted();\n    } catch (e) {\n      if (!signal?.aborted', '      signal?.throwIfAborted();\n      if (d.modelError && !d.modelList?.length) throw new Error(d.modelError);\n    } catch (e) {\n      if (!signal?.aborted');
  change('hooks/useAgentSession.ts', '  }, [isNew, newSessionCwd, session?.cwd]);', '    } finally { if (!signal?.aborted) setModelsLoading(false); }\n  }, [isNew, newSessionCwd, session?.cwd]);');
  change('hooks/useAgentSession.ts', 'agentRunning, modelNames, modelList, modelError,', 'agentRunning, modelNames, modelList, modelsLoading, modelError,');
  change('hooks/useAgentSession.ts', 'const selected = await sendAgentCommand<{ provider: string; id: string }>', 'const selected = await sendAgentCommand<{ provider: string; id: string; thinkingLevel?: string; activeLeafId?: string | null }>');
  change('hooks/useAgentSession.ts', '      // Pi persists model_change synchronously. Reload the canonical session so\n      // the model, thinking level, and active leaf all advance together.\n      modelSwitchPendingRef.current = false;\n      await loadSession(sid);', '      // The command already persisted this change. Update its small authoritative\n      // result without rereading the complete chat history.\n      const resolvedThinking = asConcreteThinkingLevel(selected.thinkingLevel);\n      if (resolvedThinking) setLiveThinkingLevel(resolvedThinking);\n      if (selected.activeLeafId !== undefined) setActiveLeafId(selected.activeLeafId);');
  change('components/ChatWindow.tsx', 'pendingBash, modelNames, modelList, modelError,', 'pendingBash, modelNames, modelList, modelsLoading, modelError,');
  change('components/ChatWindow.tsx', '      modelError={modelError}', '      modelError={modelError}\n      modelsLoading={modelsLoading}');
  change('components/ChatWindow.tsx', 'modelList, modelError, modelScopeWarnings, handleModelChange', 'modelList, modelsLoading, modelError, modelScopeWarnings, handleModelChange');
  change('components/ChatInput.tsx', '  modelError?: string | null;', '  modelError?: string | null;\n  modelsLoading?: boolean;');
  change('components/ChatInput.tsx', 'modelNames, modelList, modelError, modelScopeWarnings, onModelChange,', 'modelNames, modelList, modelError, modelsLoading = false, modelScopeWarnings, onModelChange,');
  change('components/ChatInput.tsx', '            options={modelOptions}', '            options={modelOptions}\n            loading={modelsLoading}\n            error={modelError}');
  change('components/ModelSelector.tsx', '  busy?: boolean;', '  busy?: boolean;\n  loading?: boolean;\n  error?: string | null;');
  change('components/ModelSelector.tsx', '  busy = false,', '  busy = false,\n  loading = false,\n  error = null,');
  change('components/ModelSelector.tsx', '{filter.trim() ? t("chat.noMatchingModels") : t("chat.noAvailableModels")}', '{filter.trim() ? t("chat.noMatchingModels") : loading ? "加载模型中…" : error ? "模型加载失败，重新打开重试" : t("chat.noAvailableModels")}');

  const hook='hooks/useAgentSession.ts';
  change(hook,'  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(null);','  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(null);\n  const explicitDraftThinkingRef = useRef(false);');
  change(hook,'    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.defaultThinkingLevel);','    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.defaultThinkingLevel);\n    if (isNew && !sessionIdRef.current && !explicitDraftThinkingRef.current && defaultThinkingLevelRef.current) {\n      thinkingLevelOverrideRef.current = defaultThinkingLevelRef.current;\n      setNewSessionThinkingLevel(defaultThinkingLevelRef.current);\n    }');
  change(hook,'  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {','  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {\n    if (isNew) explicitDraftThinkingRef.current = true;');

  const route='app/api/agent/[id]/route.ts';
  prepend(route,'import { getAgentDir } from "@earendil-works/pi-coding-agent";\nimport { readSessionDefaults, planSessionDefaults } from "@/lib/session-defaults-store.mjs";\nimport { openSessionManager } from "@/lib/session-reader";\n');
  change(route,'// POST /api/agent/[id] - Send a command to an existing session',`async function applySessionDefaults(session: NonNullable<ReturnType<typeof getRpcSession>>, plan: {model?: {provider:string;modelId:string};thinking?:string}, modelAlreadySet = false) {
  if (plan.model && !modelAlreadySet) await session.send({type:"set_model",...plan.model});
  if (plan.thinking) await session.send({type:"set_thinking_level",level:plan.thinking});
}

// POST /api/agent/[id] - Send a command to an existing session`);
  change(route,'    if (existing?.isAlive()) {\n      const result = await existing.send(body);',`    if (existing?.isAlive()) {
      if (body.type === "prompt" && !existing.isRunning()) {
        const defaults = readSessionDefaults(getAgentDir());
        if (defaults?.applyExisting) {
          const plan = planSessionDefaults(existing.inner.sessionManager.getBranch(), defaults);
          await applySessionDefaults(existing, plan);
        }
      }
      const result = await existing.send(body);`);
  change(route,'    const { session } = await startRpcSession(id, filePath, undefined, {',`    const defaults = body.type === "prompt" ? readSessionDefaults(getAgentDir()) : null;
    const plan = defaults?.applyExisting ? planSessionDefaults(openSessionManager(filePath).getBranch(),defaults) : {};
    const { session } = await startRpcSession(id, filePath, undefined, {`);
  change(route,'      ...(body.type === "set_model"\n        ? { replacementModel: { provider: body.provider as string, modelId: body.modelId as string } }\n        : {}),',`      ...(body.type === "set_model"
        ? { replacementModel: { provider: body.provider as string, modelId: body.modelId as string } }
        : plan.model ? { replacementModel: plan.model } : {}),`);
  change(route,'    const result = await session.send(body);','    if (body.type === "prompt") await applySessionDefaults(session, plan, Boolean(plan.model));\n    const result = await session.send(body);');
}
