// Bounded in-memory changes to the installed official Playwright bundle.
// Unsupported upstream layouts fail closed instead of launching a foreground browser.
export function patchBackgroundBootstrap(source) {
  const marker='async _openConnectPageInBrowser(clientName) {';
  const start=source.indexOf(marker);
  if(start<0||source.indexOf(marker,start+marker.length)>=0)throw new Error('Unsupported Playwright bootstrap method layout');
  const end=source.indexOf('\n      stop() {',start);
  if(end<0||end-start>6000)throw new Error('Unsupported Playwright bootstrap method boundary');
  const body=source.slice(start,end);
  // 1.63 moved the same environment token into the relay constructor. Accept
  // that bounded layout as well, but still require authenticated invitations.
  const constructor=source.slice(Math.max(0,start-6000),start);
  const tokenInConstructor=constructor.includes('this._token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;') && body.includes('url3.searchParams.set("token", this._token);');
  if(!body.includes('url3.toString()')||!(body.includes('PLAYWRIGHT_MCP_EXTENSION_TOKEN')||tokenInConstructor))throw new Error('Unsupported Playwright extension invitation contract');
  const spawn=/\(0, import_child_process\d+\.spawn\)\(executablePath, args, \{\s*windowsHide: true,\s*detached: true,\s*shell: false,\s*stdio: "ignore"\s*\}\);/g;
  const matches=[...body.matchAll(spawn)];
  if(matches.length!==1)throw new Error('Unsupported Playwright browser launch shape; refusing foreground fallback');
  const replaced=body.replace(spawn,'await globalThis.__piOpenBackgroundExtension(href);');
  return source.slice(0,start)+replaced+source.slice(end);
}

// Automatic snapshots are built in full before Pi truncates their output. On a
// large page, preserve explicit snapshots but avoid the repeated ARIA walk after
// ordinary actions. A short timeout falls back to the official behavior.
export function patchBackgroundAutomaticSnapshots(source) {
  const marker='        const snapshotToFile = this._includeSnapshot !== "explicit" || !!this._includeSnapshotFileName;';
  if(source.indexOf(marker)<0||source.indexOf(marker)!==source.lastIndexOf(marker))return source;
  const guard=`        let piSnapshotNodes = 0;
        if (this._includeSnapshot !== "none" && this._includeSnapshot !== "explicit" && !this._errors.length && this._context.currentTab()) {
          let piTimer;
          try {
            const count = await Promise.race([
              this._context.currentTabOrDie().page.evaluate(() => document.getElementsByTagName("*").length),
              new Promise(resolve => { piTimer = setTimeout(() => resolve(globalThis.__piThoriumReadSafety ? -1 : 0), 500); })
            ]);
            if (typeof count === "number" && (count > 3000 || count === -1)) {
              piSnapshotNodes = count;
              this._includeSnapshot = "none";
            }
          } catch { if (globalThis.__piThoriumReadSafety) { this._includeSnapshot = "none"; piSnapshotNodes = -1; } } finally { clearTimeout(piTimer); }
        }
        if (piSnapshotNodes) addSection("Snapshot", [piSnapshotNodes === -1 ? "Automatic snapshot omitted because the page probe did not complete. Use browser action=snapshot for fresh refs." : "Automatic snapshot skipped for large page (" + piSnapshotNodes + " nodes). Use browser action=snapshot for fresh refs."]);
`;
  return source.replace(marker,guard+marker);
}

// Extension CDP sets noDefaults=true, suppressing Playwright's standard page
// focus emulation. Restore only that override for the bridge's fixed target so
// background rAF/actionability can run; never activate a real tab or window.
export function patchBackgroundFocusEmulation(source) {
  const pattern=/if \(this\._isMainFrame\(\) && !skipDefaultOverrides\)(\s+promises\d*\.push\(this\._client\.send\("Emulation\.setFocusEmulationEnabled", \{ enabled: true \}\)\);)/g;
  if([...source.matchAll(pattern)].length!==1)throw new Error('Unsupported Playwright focus-emulation layout; refusing foreground or forced-click fallback');
  return source.replace(pattern,'if (this._isMainFrame())$1');
}

// Reuses the model bridge's request-scoped no-settle technique, but only for
// generated light reads. Arbitrary evaluation and all interactions keep settling.
export const NO_SETTLE_PREFIX='async page => { // pi:no-settle\n';
export function patchCompletionWait(source) {
  const marker='async function waitForCompletion(tab2, callback) {';
  const start=source.indexOf(marker),end=source.indexOf('\nfunction ',start+marker.length);
  if(start<0||source.indexOf(marker,start+marker.length)>=0||end<0||end-start>2500)throw Error('Unsupported Playwright completion-wait layout');
  const body=source.slice(start,end);
  for(const needle of ['result2 = await callback();','await tab2.waitForTimeout(settleMs);','tab2.page.on("request", requestListener);','Promise.race([Promise.all(promises2), timeout])','return result2;'])
    if(!body.includes(needle))throw Error('Unsupported Playwright completion-wait body');
  source=source.slice(0,start)+marker+'\n  if (globalThis.__piSkipCompletionWait?.() === true) return await callback();'+source.slice(start+marker.length);
  const timer='  const timeout = new Promise((resolve) => setTimeout(resolve, 5e3));\n  await Promise.race([Promise.all(promises2), timeout]);';
  if(!source.includes(timer))throw Error('Unsupported Playwright response timer layout');
  return source.replace(timer,'  if (promises2.length) { let timer; try { await Promise.race([Promise.all(promises2), new Promise(resolve => { timer = setTimeout(resolve, 5e3); })]); } finally { clearTimeout(timer); } }');
}
export function isLightRead(expression) {
  const s=String(expression).trim();
  if(/^(?:location\.(?:href|pathname|origin|search|hash)|document\.(?:title|readyState)|navigator\.userAgent|(?:true|false|null)|-?\d+(?:\.\d+)?)$/.test(s))return true;
  // Quoted selector text cannot terminate the expression. Unknown syntax stays on
  // the original evaluation path; this does not remove any evaluation ability.
  return /^document\.(?:getElementById|querySelector)\((?:'[^'\\\r\n]*'|"[^"\\\r\n]*")\)(?:\?\.|\.)(?:textContent|innerText|value|checked|disabled|id)$/.test(s);
}
export function completionSkipClass(message) {
  if(message?.method!=='tools/call'||!['browser_run_code','browser_run_code_unsafe'].includes(message.params?.name))return false;
  return message.params._meta?.['pi/no-settle']===true&&message.params.arguments?.code?.startsWith(NO_SETTLE_PREFIX)===true;
}
export function patchThoriumToolScope(source) {
  const before='          await tool.handle(context, parsedArguments, response2, signal);';
  const serialize='          responseObject = await response2.serialize();';
  const snapshot='      setIncludeSnapshot() {';
  for(const marker of [before,serialize,snapshot])if(source.indexOf(marker)<0||source.indexOf(marker)!==source.lastIndexOf(marker))throw Error('Unsupported Playwright tool-scope layout');
  source=source.replace(before,'          await globalThis.__piBeforeTool?.(context);\n'+before+'\n          await globalThis.__piAfterTool?.(context, response2);');
  source=source.replace(snapshot,snapshot+'\n        if (globalThis.__piSuppressSnapshot?.()) return;');
  source=source.replace(serialize,`          try { responseObject = await response2.serialize(); }
          catch (error) {
            if (!globalThis.__piActionSnapshot?.() || response2._errors.length) throw error;
            response2._includeSnapshot = "none";
            response2.addTextResult("Action completed; optional snapshot failed (no action replayed). Request an explicit snapshot for fresh refs.");
            responseObject = await response2.serialize();
          }`);
  const readResult='        const codegen2 = this._context.config.codegen ?? "typescript";';
  if(source.indexOf(readResult)<0||source.indexOf(readResult)!==source.lastIndexOf(readResult))throw Error('Unsupported Playwright result envelope layout');
  source=source.replace(readResult,'        if (globalThis.__piSkipCompletionWait?.() && !this._errors.length) return sections;\n'+readResult);
  const fileWrite='this._context.redactSecrets(data), "utf-8"';
  if(!source.includes(fileWrite))throw Error('Unsupported Playwright output redaction layout');
  source=source.replace(fileWrite,'globalThis.__piRedactOutput(this._context.redactSecrets(data)), "utf-8"');
  const errorAnchor='          responseObject = formatError(messages.join("\\n\\n"));';
  if(!source.includes(errorAnchor))throw Error('Unsupported Playwright structured error layout');
  source=source.replace(errorAnchor,errorAnchor+'\n          if (error.code === "PI_BATCH_CHANGED") responseObject._meta = { "pi/outcome": "page-changed" };');
  // Only downloads use the response event queue. Network history and console
  // output already have their own official stores; don't duplicate them forever
  // when a session uses only the light-read response path.
  const eventQueue='      _addLogEntry(entry) {\n        this._recentEventEntries.push(entry);\n      }';
  if(source.indexOf(eventQueue)<0||source.indexOf(eventQueue)!==source.lastIndexOf(eventQueue))throw Error('Unsupported Playwright event queue layout');
  source=source.replace(eventQueue,'      _addLogEntry(entry) {\n        if (entry.type === "request" || entry.type === "console") return;\n        this._recentEventEntries.push(entry);\n      }');
  const finish='          context.setRunningTool(void 0);';
  if(source.indexOf(finish)<0||source.indexOf(finish)!==source.lastIndexOf(finish))throw Error('Unsupported Playwright tool-finalization layout');
  source=source.replace(finish,'          await globalThis.__piFinishTool?.(context, responseObject);\n'+finish);
  // Both rejected actions and modal-first completion must remove the listener.
  // Otherwise every failed evaluation keeps a pending promise until a dialog opens.
  const modalRace=`        return await Promise.race([
          action().then(() => {
            this.off(TabEvents.modalState, listener);
            return [];
          }),
          promise
        ]);`;
  if(source.indexOf(modalRace)<0||source.indexOf(modalRace)!==source.lastIndexOf(modalRace))throw Error('Unsupported Playwright modal-race layout');
  source=source.replace(modalRace,`        try {
          return await Promise.race([action().then(() => []), promise]);
        } finally {
          this.off(TabEvents.modalState, listener);
        }`);
  // The browser tool accepts a zero-millisecond wait. Treat it as a supplied
  // duration, but leave the official timer and snapshot paths unchanged.
  const waitGuard='        if (!params2.text && !params2.textGone && !params2.time)\n          throw new Error("Either time, text or textGone must be provided");';
  if(source.split(waitGuard).length!==2)throw Error('Unsupported Playwright wait validation layout');
  source=source.replace(waitGuard,waitGuard.replace('!params2.time','params2.time === void 0'));
  const close='const onClose = () => backendPromise?.then((b) => b.dispose?.()).catch(serverDebug);';
  if(!source.includes(close))throw Error('Unsupported Playwright close-disposal layout');
  return source.replace(close,'const onClose = () => globalThis.__piBackendClosed = backendPromise?.then((b) => b.dispose?.()).catch(serverDebug);');
}

