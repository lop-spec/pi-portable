#!/usr/bin/env node
// Source-level downstream integration. Official fixes stay intact; no minified
// symbol/hash anchors, no local release build, and no writes before validation.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getClipboardPastePlan, normalizeClipboardImages, formatAtMentions, uploadClipboardFiles } from './patch-piweb-interactions.mjs';
import { filterSessionsForWorktree } from './patch-piweb-worktree-sessions.mjs';
import { conversationMessageText, toConversationNodeLine, conversationUserQuestion, collectConversationNodeRecords } from './patch-piweb-conversation-nodes.mjs';
import { applyServiceTierRpc } from './patch-piweb-service-tier.mjs';
import { integrateProjects } from './patch-piweb-projects.mjs';
import { integrateContextActions } from './patch-piweb-context.mjs';
import { integrateModelMenu } from './patch-piweb-model-menu.mjs';
import { integrateProcessTimeline } from './patch-piweb-process-timeline.mjs';
import { integrateComposerLayout } from './patch-piweb-composer-layout.mjs';
import { integrateRedesign } from './patch-piweb-redesign.mjs';
import { integrateHistory } from './patch-piweb-history.mjs';
import { integrateImmediateStop, integrateStopHandlerCleanup } from './patch-piweb-immediate-stop.mjs';
import { integrateToolExcerpts } from './patch-piweb-tool-excerpts.mjs';
import { integrateAskBack } from './patch-piweb-ask-back.mjs';
import { integrateProjectTree } from './patch-piweb-project-tree.mjs';
import { integrateDesktopTranscript } from './patch-piweb-desktop-transcript.mjs';
import { integrateFileContext } from './patch-piweb-file-context.mjs';
import { integrateCetusCraft } from './patch-piweb-cetus-craft.mjs';
import { integrateCraftTranscript } from './patch-piweb-craft-transcript.mjs';
import { integrateSingleWatermark } from './patch-piweb-single-watermark.mjs';
import { integrateRemoveSound } from './patch-piweb-remove-sound.mjs';
import { integrateTurnModel } from './patch-piweb-turn-model.mjs';
import { integrateSessionSettings } from './patch-piweb-session-settings.mjs';
import { integrateMerge } from './patch-piweb-merge.mjs';
import { integrateFeishuCopy } from './patch-piweb-feishu-copy.mjs';
import { integrateImmediateSteer } from './patch-piweb-immediate-steer.mjs';
import { integrateClineAgent } from './patch-piweb-cline-agent.mjs';
import { integrateForkActions } from './patch-piweb-fork-actions.mjs';
import { integrateSessionExperience } from './patch-piweb-session-experience.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const templates = path.join(repo, 'assets/piweb-overlay');
export const upstream = JSON.parse(fs.readFileSync(path.join(repo, 'assets/piweb-upstream.json'), 'utf8'));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const normalize = value => value.replaceAll('\r\n', '\n');
const template = name => normalize(fs.readFileSync(path.join(templates, name), 'utf8'));

export function integrate(getFile, { onBeforeRemoveSound, withoutMerge = false } = {}) {
  const files = new Map();
  const get = name => files.has(name) ? files.get(name) : normalize(getFile(name));
  const set = (name, value) => files.set(name, value);
  const change = (name, old, next, count = 1) => {
    const source = get(name), actual = source.split(old).length - 1;
    if (actual !== count) throw new Error(`${name}: anchor ${JSON.stringify(old.slice(0, 75))} matched ${actual}, expected ${count}; zero writes`);
    set(name, source.replaceAll(old, next));
  };
  const prepend = (name, text) => {
    const source = get(name), directive = '"use client";\n';
    set(name, source.startsWith(directive) ? directive + text + source.slice(directive.length) : text + source);
  };
  const input = 'components/ChatInput.tsx', hook = 'hooks/useAgentSession.ts', chat = 'components/ChatWindow.tsx', sidebar = 'components/SessionSidebar.tsx';
  change('bin/pi-web.js', 'const child = spawn(process.execPath, getNextNodeArgs(nextBin, nextArgs), {', 'const child = spawn(process.execPath, getNextNodeArgs(nextBin, nextArgs), {\n  windowsHide: true,');
  const runtime = normalize([getClipboardPastePlan, normalizeClipboardImages, formatAtMentions, uploadClipboardFiles, filterSessionsForWorktree, conversationMessageText, toConversationNodeLine, conversationUserQuestion, collectConversationNodeRecords].map(fn => `export ${fn.toString()}`).join('\n\n'));
  set('lib/pi-portable-runtime.js', `${runtime}\n\nexport function readPreference(key, fallback = null) {\n  if (typeof window === 'undefined') return fallback;\n  try { const value = localStorage.getItem(key); return value === null ? fallback : JSON.parse(value); }\n  catch (error) { console.error('[pi-web] preference read failed:', key, error); return fallback; }\n}\nexport function rememberPreference(key, value) {\n  try { localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value)); } catch (error) { console.error('[pi-web] preference write failed:', key, error); }\n}\n`);
  set('components/PortableControls.tsx', template('PortableControls.tsx'));
  set('lib/portable-image-urls.ts', template('portable-image-urls.ts'));
  set('components/PortableOutputImage.tsx', template('PortableOutputImage.tsx'));
  const markdown = 'components/MarkdownBody.tsx';
  prepend(markdown, 'import { portableImageUrls } from "@/lib/portable-image-urls";\nimport { PortableOutputImage } from "./PortableOutputImage";\n');
  change(markdown, '  const normalizedMarkdown = useMemo', '  const imagePlugins = useMemo(() => [markdownRehypePlugins![0], [portableImageUrls, { cwd }], ...markdownRehypePlugins!.slice(1)] as typeof markdownRehypePlugins, [cwd]);\n  const normalizedMarkdown = useMemo');
  change(markdown, 'rehypePlugins={markdownRehypePlugins}', 'rehypePlugins={imagePlugins}');
  change(markdown, 'import { ImagePreview } from "./ImagePreview";\n', '');
  change(markdown, `  return (
    <ImagePreview src={imageSrc} alt={alt ?? ""} className="markdown-image">
      {image}
    </ImagePreview>
  );`, '  return <PortableOutputImage src={imageSrc} alt={alt ?? ""} {...props} />;');
  set('components/PortableNodes.tsx', template('PortableNodes.tsx'));
  set('app/portable.css', template('portable.css'));
  set('app/globals.css', get('app/globals.css') + '\n' + template('portable.css'));

  // Official draft-store, process grouping, scroll restoration, sidebar
  // virtualization and highlight cache replace the retired 0.8.11 patches.
  prepend(sidebar, 'import { filterSessionsForWorktree } from "@/lib/pi-portable-runtime.js";\n');
  change(sidebar, '  const sessionFamilies = useMemo(() => listSessionFamilies(filteredSessions), [filteredSessions]);', '  const categorySessions = useMemo(() => showWorktreeSwitcher ? filterSessionsForWorktree(filteredSessions, worktreeState, selectedCwd) : filteredSessions, [filteredSessions, showWorktreeSwitcher, worktreeState, selectedCwd]);\n  const sessionFamilies = useMemo(() => listSessionFamilies(categorySessions), [categorySessions]);');
  change(sidebar, '{worktreeState.worktrees.length > 1 && (', '{(');
  change(sidebar, '{worktreeState.worktrees.length}', '{sessionFamilies.length}');
  change(sidebar, '  const initialLoadDone = useRef(false);', `  useEffect(() => {
    const refresh = () => { void loadSessions(false, true); };
    document.addEventListener('pi-web:refresh-sessions', refresh);
    return () => document.removeEventListener('pi-web:refresh-sessions', refresh);
  }, [loadSessions]);
  const initialLoadDone = useRef(false);`);
  change(sidebar, '<PiWebTitle />', '<PiWebTitle />\n          <span data-pi-archive-slot="true" style={{ width: 48, height: 32, flexShrink: 0 }} />');
  // The portal uses a reserved native slot, not a guessed gap or React siblings.
  change(sidebar, '      onClick={confirmDelete || renaming ? undefined : onClick}', '      data-pi-session-id={session.id}\n      onClick={confirmDelete || renaming ? undefined : onClick}');
  change(sidebar, '  const restoredRef = useRef(false);', `  const restoredRef = useRef(false);
  const restoredSnapshotIdRef = useRef<string | null>(null);
  // Restore only the selected row metadata immediately; refresh from disk in parallel.
  useEffect(() => {
    if (!initialSessionId || skipInitialProjectSelection || restoredRef.current) return;
    try {
      const stored = localStorage.getItem('pi-web:last-selected-info');
      const info = stored ? JSON.parse(stored) as SessionInfo : null;
      if (!info || info.id !== initialSessionId) return;
      if (typeof info.cwd !== 'string' || typeof info.path !== 'string' || typeof info.firstMessage !== 'string' || typeof info.created !== 'string' || typeof info.modified !== 'string' || typeof info.messageCount !== 'number') {
        console.error('[pi-web] initial session preview invalid; waiting for catalogue');
        return;
      }
      restoredRef.current = true;
      restoredSnapshotIdRef.current = info.id;
      setSelectedCwd(info.cwd);
      onSelectSession(info, true);
    } catch (error) { console.error('[pi-web] initial session preview unavailable:', error); }
  }, [initialSessionId, skipInitialProjectSelection, onSelectSession]);
  useEffect(() => {
    const id = restoredSnapshotIdRef.current;
    if (loading || error || !id) return;
    restoredSnapshotIdRef.current = null;
    const current = allSessions.find(s => s.id === id);
    if (!current && selectedSessionId === id) {
      try { localStorage.removeItem('pi-web:last-selected-info'); } catch (cause) { console.error('[pi-web] preview cleanup failed:', cause); }
      onSessionDeleted?.(id);
    }
  }, [allSessions, loading, error, selectedSessionId, onSessionDeleted]);`);
  change(sidebar, `        {loading && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.loading")}
          </div>
        )}
`, '');
  const shell = 'components/AppShell.tsx';
  change(shell, '    setLastOpenSession(projectKey, selectedSession.id);', `    setLastOpenSession(projectKey, selectedSession.id);
    try { localStorage.setItem('pi-web:last-selected-info', JSON.stringify({ ...selectedSession, firstMessage: selectedSession.firstMessage.slice(0, 320) })); }
    catch (error) { console.error('[pi-web] initial session preview save failed:', error); }`);
  change(shell, `    if (
      currentProject === newProject
      && (selectedSession !== null || currentFreshCwd === cwd)
    ) {
      return;
    }`, `    if (currentFreshCwd === cwd || selectedSession?.cwd === cwd) return;`);
  change(shell, `    if (currentProject !== newProject) {
      // File tabs are keyed by absolute path, so tabs opened in the previous
      // project must not linger. Same-project worktree switches keep them.
      setFileTabs([]);`, `    {
      // A worktree is a portable session category. Clear files but leave
      // independently-owned terminal tabs and their processes untouched.
      setFileTabs([]);`);
  change(shell, '      restoreWorkspaceContext(newProject, cwd);', '      if (currentProject !== newProject) restoreWorkspaceContext(newProject, cwd);');

  const models = 'app/api/models/route.ts';
  change(models, 'import { getSupportedThinkingLevels }', 'import { getSupportedThinkingLevels, clampThinkingLevel }');
  change(models, 'async function loadModels(cwd: string): Promise<ModelsData>', 'async function loadModels(cwd: string, force = false): Promise<ModelsData>');
  change(models, '  const modelError = services.modelRuntime.getError();', `  const refreshed = await services.modelRuntime.refresh({ allowNetwork: true, force, providers: ['openai-codex'] });
  if (refreshed.errors.size) console.error('[pi-web] model catalog refresh failed:', [...refreshed.errors.keys()].join(','));
  const modelError = services.modelRuntime.getError();`);
  change(models, '    thinkingLevels[key] = getSupportedThinkingLevels(m);', `    thinkingLevels[key] = getSupportedThinkingLevels(m);
    thinkingLevelPins[\`\${m.provider}/\${m.id}\`] = clampThinkingLevel(m,
      (thinkingLevelPins[\`\${m.provider}/\${m.id}\`] ?? settings.getModelThinkingLevel(m.provider, m.id) ?? settings.getDefaultThinkingLevel() ?? 'medium') as Parameters<typeof clampThinkingLevel>[1]);`);
  change(models, 'return Response.json(await loadModelsWithCache(cwd, () => loadModels(cwd)));', 'return Response.json(await (new URL(req.url).searchParams.get("refresh") === "1" ? loadModels(cwd, true) : loadModelsWithCache(cwd, () => loadModels(cwd))));');
  change(models, '  } catch {\n    return Response.json(withSafeModelLoadFailure(EMPTY_MODELS));', '  } catch (error) {\n    console.error("[pi-web] model listing failed:", error);\n    return Response.json(withSafeModelLoadFailure(EMPTY_MODELS));');

  // Pi Web 0.9.3 already caches authoritative session snapshots with revision
  // checks and pagination; do not maintain a second, stale-prone view cache.
  change(input, '  isStreaming: boolean;', '  isStreaming: boolean;\n  loadingHistory?: boolean;');
  change(input, 'onSteer, onFollowUp, isStreaming, model,', 'onSteer, onFollowUp, isStreaming, loadingHistory = false, model,');
  change(input, '[value, attachedImages, isStreaming, runBuiltinCommand, onSend, clearInput, onAudioUnlock]', '[value, attachedImages, isStreaming, loadingHistory, runBuiltinCommand, onSend, clearInput, onAudioUnlock]');
  change(chat, '      isStreaming={sessionBusy}', '      isStreaming={sessionBusy}\n      loadingHistory={loading}');
  change(chat, `  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
         {t("chat.loadingSession")}
      </div>
    );
  }

`, '  // Keep the composer and layout mounted while the cold history loads.\n  // Sending stays disabled until the authoritative response arrives.\n\n');
  change(hook, 'const loadModels = useCallback(async (signal?: AbortSignal) => {', 'const loadModels = useCallback(async (signal?: AbortSignal, force = false) => {');
  change(hook, 'const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";', 'const modelsUrl = (modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models") + (force ? (modelCwd ? "&" : "?") + "refresh=1" : "");');
  change(hook, '  const handleBuiltinSlashCommand = useCallback', `  useEffect(() => {
    let controller: AbortController | null = null;
    const refresh = (event: MouseEvent) => {
      const button = event.target instanceof Element ? event.target.closest('.model-selector>button[aria-haspopup="listbox"]') : null;
      if (!button || button.getAttribute('aria-expanded') === 'true') return;
      controller?.abort(); controller = new AbortController();
      void loadModels(controller.signal, true).catch(error => {
        if (error?.name !== 'AbortError') console.error('[pi-web] live model refresh failed:', error);
      });
    };
    document.addEventListener('click', refresh, true);
    return () => { controller?.abort(); document.removeEventListener('click', refresh, true); };
  }, [loadModels]);

  const handleBuiltinSlashCommand = useCallback`);
  change(hook, 'const handleModelChange = useCallback(async (provider: string, modelId: string) => {', 'const handleModelChange = useCallback(async (provider: string, modelId: string) => {\n    if (modelSwitchPendingRef.current) return;');
  change(hook, `      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      } catch (e) {
        console.error("Failed to set model:", e);
      }`, `      modelSwitchPendingRef.current = true;
      setModelSwitching(true);
      try {
        const sid = sessionIdRef.current ?? await ensureNewSession();
        if (!sid) throw new Error("会话初始化失败");
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      } catch (e) {
        console.error("Failed to set model:", e);
        addNotice({ type: "error", message: "默认模型保存失败：" + (e instanceof Error ? e.message : String(e)) });
      } finally {
        modelSwitchPendingRef.current = false;
        setModelSwitching(false);
      }`);
  change(hook, '[addNotice, currentModelOverride, isNew, loadSession, setNewSessionModel]', '[addNotice, currentModelOverride, ensureNewSession, isNew, loadSession, setNewSessionModel]');
  change(hook, '        default:\n          return { handled: false };', `        case "lop-followup-ui": {
          if (!sid || !['thorough','target','root-cause','root-fix','plan','off'].includes(args)) return complete({ handled: true, error: '自动追问模式或会话无效' });
          await sendAgentCommand(sid, { type: 'prompt', message: \`/lop-followup \${args}\` });
          const state = await sendAgentCommand<{ extensionStatuses?: ExtensionStatusItem[] }>(sid, { type: 'get_state' });
          if (state?.extensionStatuses) setExtensionStatuses(state.extensionStatuses);
          return complete({ handled: true, message: args === 'off' ? '自动追问已停止' : '自动追问模式已选择' });
        }
        default:
          return { handled: false };`);

  change('lib/pi-types.ts', 'setModel(model: ModelLike): Promise<void>;', 'setModel(model: ModelLike, options?: { persist?: boolean }): Promise<void>;');
  change('lib/pi-types.ts', '    state?: {', '    state: {');
  const rpc = 'lib/rpc-manager.ts';
  change(rpc, '        await this.inner.setModel(model);', `        const sessionThinkingLevel = this.inner.agent.state?.thinkingLevel ?? "off";
        await this.inner.setModel(model, { persist: true });
        // SDK setModel reloads per-model/global defaults. A model choice is not an effort choice.
        this.inner.setThinkingLevel(sessionThinkingLevel);
        await this.inner.settingsManager.flush();
        const errors = this.inner.settingsManager.drainErrors();
        if (errors.length) { console.error('[pi-web] global model default persist failed:', errors); throw new Error('Failed to persist global model default'); }`);
  // Reuse the already-tested provider hook without changing model dispatch.
  const tier = applyServiceTierRpc('case"set_thinking_level":{let level=command.level;').out.split('case"set_thinking_level":')[0];
  set('lib/pi-portable-tier.js', `export function setPortableServiceTier(inner, serviceTier) {\n  const command = { serviceTier };\n  return function() { switch('set_service_tier') { ${tier} } }.call({ inner });\n}\n`);
  prepend(rpc, 'import { setPortableServiceTier } from "@/lib/pi-portable-tier.js";\n');
  change(rpc, '      case "set_thinking_level": {', '      case "set_service_tier": return setPortableServiceTier(this.inner, command.serviceTier);\n      case "set_thinking_level": {');

  prepend(input, 'import { PortableFollowup } from "./PortableControls";\nimport { getClipboardPastePlan, normalizeClipboardImages, formatAtMentions, uploadClipboardFiles } from "@/lib/pi-portable-runtime.js";\n');
  change(input, '  const [toolDropdownOpen, setToolDropdownOpen]', `  const [pasteStatus, setPasteStatus] = useState({ busy: false, error: "" });
  const pasteTarget = JSON.stringify([cwd, draftKey]);
  const pasteTargetRef = useRef(pasteTarget);
  pasteTargetRef.current = pasteTarget;
  const pendingPastes = useRef(new Map<string, number>());
  const pasteMountedRef = useRef(true);
  useEffect(() => { pasteMountedRef.current = true; return () => { pasteMountedRef.current = false; }; }, []);
  useEffect(() => { setPasteStatus({ busy: (pendingPastes.current.get(pasteTarget) ?? 0) > 0, error: "" }); }, [pasteTarget]);
  const [toolDropdownOpen, setToolDropdownOpen]`);
  change(input, '    const msg = value.trim();', '    if ((pendingPastes.current.get(pasteTargetRef.current) ?? 0) > 0) return;\n    const msg = value.trim();', 2);
  change(input, '  const handleSend = useCallback(async () => {\n    if ((pendingPastes.current.get(pasteTargetRef.current) ?? 0) > 0) return;', '  const handleSend = useCallback(async () => {\n    if (loadingHistory || (pendingPastes.current.get(pasteTargetRef.current) ?? 0) > 0) return;');
  change(input, 'disabled={!value.trim() && !attachedImages.length}', 'disabled={loadingHistory || pasteStatus.busy || (!value.trim() && !attachedImages.length)}');
  change(input, 'const canQueueStreamingMessage = hasInputText || attachedImages.length > 0;', 'const canQueueStreamingMessage = !pasteStatus.busy && (hasInputText || attachedImages.length > 0);');
  change(input, 'const THINKING_LEVELS = ["auto",', 'const THINKING_LEVELS = [');
  change(input, '  auto: "chat.thinkingUseDefault", off:', '  off:');
  change(input, 'const lvl = resolvedThinkingLevel ?? "auto";', 'const lvl = resolvedThinkingLevel ?? "未确认";');
  change(input, 'if (lvl === "auto" || !thinkingLevelMap)', 'if (!thinkingLevelMap)');
  change(input, '                      if (lvl === "auto") return true;\n', '');
  change(input, '(lvl !== "auto" && thinkingLevelMap)', 'thinkingLevelMap');
  change(input, '                      const isActive = lvl === "auto"\n                        ? isAutoThinkingSelection\n                        : !isAutoThinkingSelection && resolvedThinkingLevel === lvl;', '                      const isActive = resolvedThinkingLevel === lvl;');
  change(input, '                            if (lvl === "auto") {\n                              if (!isAutoThinkingSelection) onThinkingLevelChange("auto");\n                              return;\n                            }\n                            if (!isActive || isAutoThinkingSelection) onThinkingLevelChange(lvl);', '                            if (!isActive || isAutoThinkingSelection) onThinkingLevelChange(lvl);');
  const pasteStart = get(input).indexOf('  const handlePaste = useCallback(');
  const pasteEnd = get(input).indexOf('\n\n  useEffect', pasteStart);
  if (pasteStart < 0 || pasteEnd < 0) throw new Error('native paste handler missing');
  change(input, get(input).slice(pasteStart, pasteEnd), `  const insertPastedText = useCallback((text: string, separate = false) => {
    if (!text) return;
    const ta = textareaRef.current;
    const current = ta?.value ?? valueRef.current;
    const start = ta?.selectionStart ?? current.length, end = ta?.selectionEnd ?? current.length;
    const before = current.slice(0, start), after = current.slice(end);
    const inserted = (separate && before && !/\\s$/.test(before) ? ' ' : '') + text + (separate && after && !/^\\s/.test(after) ? ' ' : '');
    const next = before + inserted + after;
    valueRef.current = next; setValue(next); setAtQuery(null);
    requestAnimationFrame(() => { if (ta?.isConnected) { ta.focus(); ta.setSelectionRange(start + inserted.length, start + inserted.length); ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 200) + 'px'; } });
  }, []);
  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    if (compact) return;
    const plan = getClipboardPastePlan(e.clipboardData);
    if (!plan.shouldPreventDefault) return;
    e.preventDefault(); const target = pasteTarget;
    setPasteStatus({ busy: false, error: '' });
    insertPastedText([plan.text, formatAtMentions(plan.paths)].filter(Boolean).join(' '));
    if (plan.images.length) processImageFiles(normalizeClipboardImages(plan.images));
    if (!plan.others.length) return;
    pendingPastes.current.set(target, (pendingPastes.current.get(target) ?? 0) + 1);
    setPasteStatus({ busy: true, error: '' });
    try {
      const result = await uploadClipboardFiles(plan.others, cwd);
      if (result.errors.length) console.error('[pi-web] file paste failed:', result.errors);
      if (!pasteMountedRef.current || target !== pasteTargetRef.current) {
        console.warn('[pi-web] paste target changed; files saved in original project, not inserted into another draft:', result.uploaded);
        return;
      }
      if (result.uploaded.length) insertPastedText(formatAtMentions(result.uploaded), true);
      if (result.errors.length) setPasteStatus(previous => ({ ...previous, error: [previous.error, ...result.errors].filter(Boolean).join('; ') }));
    } catch (error) {
      console.error('[pi-web] file paste failed:', error);
      if (target === pasteTargetRef.current) setPasteStatus(previous => ({ ...previous, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      const pending = (pendingPastes.current.get(target) ?? 1) - 1;
      if (pending) pendingPastes.current.set(target, pending); else pendingPastes.current.delete(target);
      if (target === pasteTargetRef.current) setPasteStatus(previous => ({ ...previous, busy: pending > 0 }));
    }
  }, [compact, cwd, pasteTarget, processImageFiles, insertPastedText]);`);
  // Keep the upstream model selector and live thinking/tool controls in place.
  change(input, '          </div>\n\n          {/* spacer */}', '            <PortableFollowup disabled={isStreaming} run={onBuiltinCommand} load={onLoadSlashCommands} />\n          </div>\n\n          {/* spacer */}');
  change(input, '            onPaste={handlePaste}', '            onPaste={handlePaste}');
  change(input, '      <ModelErrorBanner error={modelError} />', '      {(pasteStatus.busy || pasteStatus.error) && <div className="pw-paste-status" role={pasteStatus.error ? "alert" : "status"}>{pasteStatus.error ? `文件粘贴失败：${pasteStatus.error}` : "正在粘贴文件…"}</div>}\n      <ModelErrorBanner error={modelError} />');
  change('components/ModelSelector.tsx', 'aria-label={ariaLabel}', 'aria-label={ariaLabel ?? `当前模型：${currentName}`}', 2);
  change('components/ModelSelector.tsx', 'sortedOptions.length > 0 || onClear ? "Change model"', 'sortedOptions.length > 0 || onClear ? `当前模型：${currentName}`');
  const tools = 'lib/tool-preset-preference.ts';
  const toolStart = get(tools).indexOf('export function getPreferredToolPreset(');
  const toolEnd = get(tools).indexOf('\nexport function setPreferredToolPreset', toolStart);
  change(tools, get(tools).slice(toolStart, toolEnd), 'export function getPreferredToolPreset(): ToolPreset { return "full"; }\n');
  change('hooks/useAudio.ts', '    if (typeof window === "undefined") return true;\n    const stored = localStorage.getItem("pi-sound-enabled");\n    return stored === null ? true : stored === "true";', '    // Keep the saved sound preference; removing the button must not override it.\n    if (typeof window === "undefined") return true;\n    const stored = localStorage.getItem("pi-sound-enabled");\n    return stored === null ? true : stored === "true";');

  prepend(chat, 'import { PortableNodes } from "./PortableNodes";\nimport { PortableScrollBottom } from "./PortableControls";\n');
  change(chat, 'export function ChatWindow({ session, searchTarget, onSearchTargetHandled,', 'export function ChatWindow({ session, searchTarget: externalSearchTarget, onSearchTargetHandled: externalSearchHandled,');
  const headerEnd = get(chat).indexOf('}: Props) {', get(chat).indexOf('export function ChatWindow('));
  if (headerEnd < 0) throw new Error('ChatWindow props end missing');
  const at = headerEnd + '}: Props) {'.length;
  set(chat, get(chat).slice(0, at) + `
  const [nodeTarget, setNodeTarget] = useState<Props['searchTarget']>(null);
  const [nodeNavigationError, setNodeNavigationError] = useState("");
  const searchTarget = nodeTarget ?? externalSearchTarget;
  const onSearchTargetHandled = useCallback((target: { sessionId: string; entryId: string }) => {
    setNodeTarget(null); externalSearchHandled?.(target);
  }, [externalSearchHandled]);
` + get(chat).slice(at));
  const minimapStart = get(chat).indexOf('        {isMobile || pendingScrollRestore ? null : (\n          <ChatMinimap');
  const minimapEnd = get(chat).indexOf('\n        </>}', minimapStart);
  if (minimapStart < 0 || minimapEnd < 0) throw new Error('native minimap mount missing');
  change(chat, get(chat).slice(minimapStart, minimapEnd), `        <PortableScrollBottom container={scrollContainerRef} />
        <PortableNodes sessionId={session?.id ?? sessionIdRef.current ?? undefined} leafId={activeLeafId} messages={messages} entryIds={entryIds} navigating={Boolean(nodeTarget)} navigationError={nodeNavigationError} onSelect={entryId => {
          const sessionId = session?.id ?? sessionIdRef.current;
          setNodeNavigationError("");
          if (sessionId) setNodeTarget({ sessionId, entryId });
          else { console.error("[pi-web] conversation navigation missing session"); setNodeNavigationError("会话尚未就绪，请重试"); }
        }} />`);
  const searchStart = get(chat).indexOf('  useEffect(() => {\n    if (!searchTarget || loading) return;');
  const searchEnd = get(chat).indexOf('\n  useLayoutEffect(() => {\n    if (!pendingSearchScroll', searchStart);
  if (searchStart < 0 || searchEnd < 0) throw new Error('search navigation effect missing');
  change(chat, get(chat).slice(searchStart, searchEnd), template('conversation-navigation.effect.txt'));
  change(chat, '    setPendingSearchScroll(null);\n    onSearchTargetHandled?.(pendingSearchScroll);', `    if (!element) {
      console.error("[pi-web] conversation navigation target not rendered:", pendingSearchScroll.entryId);
      setNodeNavigationError("消息已加载但未能定位，请重试");
    }
    setPendingSearchScroll(null);
    onSearchTargetHandled?.(pendingSearchScroll);`);

  // Process rendering (reasoning visible, tool runs folded) lives in patch-piweb-process-timeline.mjs.

  const context = 'app/api/sessions/[id]/context/route.ts';
  prepend(context, 'import { collectConversationNodeRecords } from "@/lib/pi-portable-runtime.js";\n');
  change(context, '    // `before` is the oldest entry already on the client;', `    if (url.searchParams.get('nodes') === '1') {
      const branch = sm.getBranch(leafId).filter(entry => entry.type === 'message');
      const records = collectConversationNodeRecords(branch.map(entry => entry.message), branch.map(entry => entry.id));
      const nodes = records.map(({ role, text, fullText, entryId }) => ({ role, text, fullText, entryId }));
      return NextResponse.json({ nodes }, { headers: { 'Cache-Control': 'no-store' } });
    }
    // \`before\` is the oldest entry already on the client;`);
  change(context, '  } catch (error) {\n    return NextResponse.json', '  } catch (error) {\n    console.error("[pi-web] conversation context failed:", error);\n    return NextResponse.json');
  integrateProjects({ set, change, prepend, template });
  // The catalogue is navigation metadata, not a transport for entire prompts.
  // Search reads the original JSONL through its own endpoint.
  change('app/api/sessions/route.ts', '        sessions,\n        portableProjects:', '        sessions: sessions.map(s => ({ ...s, firstMessage: s.firstMessage.slice(0, 320) })),\n        portableProjects:', 2);
  integrateContextActions({ get, set, change, prepend, template });
  integrateModelMenu({ set, change, prepend, template });
  integrateProcessTimeline({ get, set, change, prepend, template });
  integrateComposerLayout({ change });
  const pkg = JSON.parse(get('package.json'));
  pkg.piPortable = { upstreamRef: upstream.ref, sourceOverlay: 1 };
  set('package.json', JSON.stringify(pkg, null, 2) + '\n');
  // Whole-file templates of the 2026-10 front-end rewrite go last: their pinned bases are the output above.
  integrateRedesign({ get, set });
  integrateHistory({ get, set, change, prepend, template });
  integrateSingleWatermark({ change });
  integrateImmediateStop({ change, set, template });
  integrateToolExcerpts({ get, set, change, prepend, template });
  integrateAskBack({ change });
  // A steering interjection should not silently replace the work already in progress.
  // Leave normal sends, queued follow-ups and slash-command arguments unchanged.
  change(hook, `        message,
        streamingBehavior: behavior,`, `        message: behavior === "steer" && !message.trimStart().startsWith("/")
          ? \`\${message}\\n\\n请继续原任务。\`
          : message,
        streamingBehavior: behavior,`);
  integrateProjectTree({ get, set, change, prepend, template });
  // Image generation never falls through to prompt processing or a chat-model turn.
  set('lib/portable-image-dispatch.ts', template('portable-image-dispatch.ts'));
  prepend('lib/rpc-manager.ts', 'import { dispatchPortableImage } from "@/lib/portable-image-dispatch";\n');
  change('lib/rpc-manager.ts', '  private pendingPromptCount = 0;', '  private pendingPromptCount = 0;\n  private imageInFlight = false;');
  change('lib/rpc-manager.ts', 'this.pendingPromptCount > 0 || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning', 'this.pendingPromptCount > 0 || this.imageInFlight || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning', 2);
  change('lib/rpc-manager.ts', '    return type === "prompt"\n      || type === "steer"', '    return type === "codex_image"\n      || type === "prompt"\n      || type === "steer"');
  change('lib/rpc-manager.ts', '    const tracksMutation = !allowedDuringReplacement;', `    if ((this.inner.sessionManager as unknown as Record<symbol, unknown>)[Symbol.for("pi.codex-imagegen.persistence-failed")] && !allowedDuringReplacement) {
      throw new Error("会话记录保存异常，请勿继续当前会话，另开新会话。");
    }
    if (this.imageInFlight && !allowedDuringReplacement) {
      throw new Error("图片正在生成，请等待结果；当前请求不能通过停止按钮取消。");
    }
    if (type === "codex_image") {
      if (this.isRunning() || this.activeMutatingCommands > 0 || this.sessionReplacement) throw new Error("会话忙碌，请稍后再试");
      this.imageInFlight = true;
    }
    const tracksMutation = !allowedDuringReplacement;`);
  change('lib/rpc-manager.ts', '      if (type === "prompt" || type === "steer" || type === "follow_up") {', '      if (type === "codex_image" || type === "prompt" || type === "steer" || type === "follow_up") {');
  change('lib/rpc-manager.ts', '      switch (type) {\n      case "prompt": {', `      switch (type) {
      case "codex_image":
        return await dispatchPortableImage(this.inner, command.message, command.images);
      case "prompt": {`);
  change('lib/rpc-manager.ts', '          isPromptRunning: this.pendingPromptCount > 0,', '          isPromptRunning: this.pendingPromptCount > 0 || this.imageInFlight,');
  change('lib/rpc-manager.ts', '      if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);', `      if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);
      if (type === "codex_image") {
        this.imageInFlight = false;
        invalidateSessionListCache();
        if (this._alive) this.resetIdleTimer();
        this.emit({ type: "prompt_done" });
      }`);
  integrateDesktopTranscript({ get, set, change, template });
  integrateFileContext({ get, set, change, prepend, template });
  integrateCetusCraft({ get, set, change, prepend, template });
  integrateCraftTranscript({ get, set, change, template });
  integrateStopHandlerCleanup({ get, change, template });
  onBeforeRemoveSound?.(new Map(files));
  integrateRemoveSound({ get, set, change });
  integrateTurnModel({ change, set, template });
  integrateSessionSettings({ set, change, prepend, template });
  integrateSessionExperience({ get, set, change, prepend, template });
  // withoutMerge 只给合同测试用：拿到合并步骤之前的状态，验证锚点与漂移时的拒绝。
  if (!withoutMerge) {
    integrateMerge({ get, set, change, prepend, template });
    integrateFeishuCopy({ get, set, change, prepend, template });
  }
  integrateImmediateSteer({ change });
  integrateClineAgent({ set, change, prepend, template });
  integrateForkActions({ set, change, template });
  // The selected chat may have missed its terminal SSE event. On a confirmed
  // running-list transition, refresh only an open tool tail, never resend it.
  change(hook, "  const settleReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);", `  const observedRunningSessionRef = useRef<string | null>(null);
  useEffect(() => {
    const sid = session?.id;
    const previous = observedRunningSessionRef.current;
    observedRunningSessionRef.current = opts.sessionRunning ? sid ?? null : null;
    if (!sid || previous !== sid || opts.sessionRunning || agentRunningRef.current || bashRunningRef.current) return;
    const last = messagesRef.current.findLast(message => message.role === "assistant" || message.role === "user");
    if (last?.role === "user" || (last?.role === "assistant" && last.stopReason === "toolUse")) void loadSession(sid);
  }, [session?.id, opts.sessionRunning, loadSession]);

  const settleReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);`);
  return files;
}

function backup(file) {
  const label = 'source-' + sha(file).slice(0, 10);
  const output = execFileSync(process.execPath, [path.join(repo, 'tools/backup.mjs'), file, '--label', label], { encoding: 'utf8', windowsHide: true });
  const match = output.match(/ -> (.+) \d+B sha=/u);
  if (!match) throw new Error(`backup readback missing: ${file}`);
  return match[1];
}
export function patchSource(root, { check = false } = {}) {
  root = path.resolve(root);
  const actualRef = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
  if (actualRef !== upstream.ref) throw new Error(`upstream commit mismatch: expected ${upstream.ref}, got ${actualRef}`);
  const stateFile = path.join(root, '.pi-portable-overlay.json');
  const previous = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  if (previous && previous.upstream !== upstream.ref) throw new Error('previous overlay uses another upstream base; use a matching clean checkout');
  const bases = new Map();
  for (const [name, record] of Object.entries(previous?.files || {})) {
    const file = path.join(root, name);
    if (!fs.existsSync(file) || sha(fs.readFileSync(file)) !== record.patchedSha) throw new Error(`${name}: unknown edit after last overlay; refusing overwrite`);
  }
  const getFile = name => {
    const file = path.join(root, name), record = previous?.files[name];
    if (record) {
      if (sha(fs.readFileSync(file)) !== record.patchedSha) throw new Error(`${name}: unknown edit after last overlay; preserve it before upgrade`);
      if (!record.backup) throw new Error(`${name}: generated file cannot be used as an upstream base`);
      const original = fs.readFileSync(record.backup, 'utf8');
      if (sha(original) !== record.baseSha) throw new Error(`${name}: upstream backup hash mismatch`);
      bases.set(name, original); return original;
    }
    const original = fs.readFileSync(file, 'utf8'); bases.set(name, original); return original;
  };
  const version = JSON.parse(getFile('package.json')).version;
  if (version !== upstream.version) throw new Error(`expected pi-web ${upstream.version}, got ${version}`);
  const files = integrate(getFile);
  const changed = [...files].filter(([name, content]) => !fs.existsSync(path.join(root, name)) || normalize(fs.readFileSync(path.join(root, name), 'utf8')) !== content);
  if (check || changed.length === 0) return { checked: check, changed: changed.map(([name]) => name), upstream: upstream.ref };
  const records = { ...(previous?.files || {}) };
  // Protect all existing targets first. Any failed backup aborts before writes.
  for (const [name] of changed) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) {
      const saved = backup(file);
      if (!records[name]) records[name] = { backup: saved, baseSha: sha(bases.get(name) ?? fs.readFileSync(saved, 'utf8')) };
    } else records[name] = { backup: null, baseSha: null };
  }
  if (fs.existsSync(stateFile)) backup(stateFile);
  for (const [name, content] of changed) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
    if (fs.readFileSync(file, 'utf8') !== content) throw new Error(`${name}: readback mismatch`);
    records[name].patchedSha = sha(content);
  }
  fs.writeFileSync(stateFile, JSON.stringify({ upstream: upstream.ref, files: records }, null, 2) + '\n');
  return { changed: changed.map(([name]) => name), upstream: upstream.ref };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--source');
  if (at < 0) throw new Error('usage: patch-piweb-source.mjs --source <official checkout> [--check]');
  try { console.log(JSON.stringify(patchSource(process.argv[at + 1], { check: process.argv.includes('--check') }))); }
  catch (error) { console.error('[pi-web source overlay] refused:', error.message); process.exitCode = 1; }
}
