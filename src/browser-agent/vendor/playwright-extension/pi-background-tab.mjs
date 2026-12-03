// A machine-local tab identity survives MCP disconnects and extension worker reloads.
// Never adopt an ordinary user page just because its title or URL happens to match.
export const FIXED_TAB_KEY = 'pi-background-fixed-tab';
// IndexedDB is available in MV3 workers without new extension permissions.
export const tabIdentityStorage = {
  async access(write, value) {
    const db = await new Promise((resolve,reject) => {
      const request = indexedDB.open('pi-background-tab',1);
      request.onupgradeneeded = () => request.result.createObjectStore('identity');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Fixed-tab identity database is blocked'));
    });
    try {
      return await new Promise((resolve,reject) => {
        const transaction = db.transaction('identity',write?'readwrite':'readonly');
        const store = transaction.objectStore('identity');
        const request = write ? store.put(value,FIXED_TAB_KEY) : store.get(FIXED_TAB_KEY);
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error('Fixed-tab identity transaction failed'));
      });
    } finally { db.close(); }
  },
  get() { return this.access(false); },
  set(value) { return this.access(true,value); },
};
// Only identities persist; leases belong to live connections. A worker restart must
// still consult Chrome's debugger state before treating a saved identity as idle.
// 'about:blank', 'connect' (our own connection page) or the page origin. Only the lease
// holder may navigate a pooled tab, so a different origin at the next acquire than the
// one recorded at release means the user or another client took the tab over.
export function originOf(url, connectionUrl) {
  if (!url || url === 'about:blank') return 'about:blank';
  if (connectionUrl && url.split(/[?#]/,1)[0] === connectionUrl) return 'connect';
  try { return new URL(url).origin; } catch { return url; }
}
// Exact HTTPS origins only; never adopt matching user tabs into the pool.
const MODEL_ORIGINS = new Set([
  'https://chatgpt.com', 'https://aistudio.google.com', 'https://aistudio.xiaomimimo.com',
  'https://chat.qwen.ai', 'https://www.kimi.com', 'https://studio.stepfun.com',
  'https://chat.deepseek.com', 'https://chat.z.ai', 'https://aily.feishu.cn',
]);
export function isModelTabUrl(url) {
  try { const parsed = new URL(url); return parsed.protocol === 'https:' && MODEL_ORIGINS.has(parsed.origin); } catch { return false; }
}
const urlFingerprint=async url=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(url))),x=>x.toString(16).padStart(2,'0')).join('');
export function createFixedTabPool(api = chrome, storage = tabIdentityStorage) {
  let ids, origins = {}, urlHashes = {}, modelPinOwners = {}, identity = {}, dirty = false, tail = Promise.resolve();
  const lastUrls=new Map(),surrendered=new Set();
  const leases = new Map(), revisions = new Map(), manualPinRevisions = new Map(), expectedPins = new Map(), expectedRetirements = new Set();
  const validId = id => Number.isInteger(id) && id >= 0;
  const revision = id => revisions.get(id) || 0;
  const tabUrl = tab => tab.pendingUrl || tab.url || '';
  function enqueue(work, label) {
    const pending = tail.then(work).catch(error => {
      console.error('[pi-background] '+label, error.message);
      throw error;
    });
    tail = pending.then(() => {}, () => {});
    return pending;
  }
  async function loadIdentity() {
    if (ids) return;
    const saved = await storage.get();
    let nextIds, nextOrigins = {}, nextPins = {};
    if (saved == null) nextIds = [];
    else if (validId(saved)) { nextIds = [saved]; dirty = true; }
    else if (saved.version === 2 && Array.isArray(saved.tabIds) && saved.tabIds.every(validId)) {
      nextIds = [...new Set(saved.tabIds)];
      nextOrigins = saved.origins && typeof saved.origins === 'object' ? Object.fromEntries(Object.entries(saved.origins).filter(([id,origin]) => nextIds.includes(Number(id)) && typeof origin === 'string')) : {};
      if (saved.modelPinOwners !== undefined) {
        if (!saved.modelPinOwners || typeof saved.modelPinOwners !== 'object' || Array.isArray(saved.modelPinOwners) ||
            !Object.entries(saved.modelPinOwners).every(([id,state]) => /^(0|[1-9]\d*)$/.test(id) && validId(Number(id)) && ['pending','owned'].includes(state)))
          throw new Error('Invalid model pin ownership; refusing to overwrite it');
        nextPins = Object.fromEntries(Object.entries(saved.modelPinOwners).filter(([id]) => nextIds.includes(Number(id))));
      }
      identity = {...saved};
    } else throw new Error('Invalid background tab pool identity; refusing to overwrite it');
    ids = nextIds; origins = nextOrigins; modelPinOwners = nextPins;
    urlHashes=Object.fromEntries(Object.entries(saved?.urlHashes||{}).filter(([id,hash])=>nextIds.includes(Number(id))&&/^[a-f0-9]{64}$/.test(hash)));
  }
  async function persist() {
    dirty = true;
    // Preserve version-2 extension fields, and do not add ownership to old manual pins.
    const value = {...identity,version:2,tabIds:[...ids],origins:{...origins},urlHashes:{...urlHashes}};
    if (Object.keys(modelPinOwners).length || Object.hasOwn(identity,'modelPinOwners')) value.modelPinOwners = {...modelPinOwners};
    await storage.set(value);
    identity = value; dirty = false;
  }
  function dropIdentity(id) {
    delete origins[id]; delete modelPinOwners[id]; expectedPins.delete(id); expectedRetirements.delete(id);
    revisions.delete(id);manualPinRevisions.delete(id);delete urlHashes[id];lastUrls.delete(id);surrendered.delete(id);
  }
  async function forgetPin(id) {
    await loadIdentity();
    if (!ids.includes(id) || !Object.hasOwn(modelPinOwners,id)) return;
    delete modelPinOwners[id];
    await persist();
    console.info('[pi-background] model-pin-manual-change; ownership released', id);
  }
  async function reconcilePin(id, observedRevision) {
    await loadIdentity();
    if (!ids.includes(id)) return;
    if (dirty) await persist();
    if (revision(id) !== observedRevision) {
      console.info('[pi-background] model-pin-navigation-superseded', id); return;
    }
    const tab = await api.tabs.get(id);
    if (revision(id) !== observedRevision) {
      console.info('[pi-background] model-pin-read-raced-navigation', id); return;
    }
    const allowed = isModelTabUrl(tabUrl(tab));
    const owned = modelPinOwners[id] === 'owned';
    // Idle pool identities are not permission to repin a page the user is using.
    if (allowed && ![...leases.values()].includes(id)) {
      console.info('[pi-background] model-pin-skipped; no-live-lease', id); return;
    }
    if (tab.pinned && (allowed || !owned)) return; // Existing/manual pins are never adopted.
    if (!tab.pinned && !allowed) {
      if (Object.hasOwn(modelPinOwners,id)) { delete modelPinOwners[id]; await persist(); }
      return;
    }
    const pinned = allowed;
    // A pending write is NOT evidence of ownership after a worker restart. Only a
    // successful tabs.update followed by a committed 'owned' record grants that.
    // Persist before any pin mutation; storage failure must not authorize a write.
    modelPinOwners[id] = 'pending';
    let fresh;
    try { await persist(); fresh = await api.tabs.get(id); }
    catch (error) {
      if (!pinned && (manualPinRevisions.get(id) || 0) <= observedRevision) modelPinOwners[id] = 'owned';
      else delete modelPinOwners[id];
      dirty = true; // No Chrome mutation was authorized; retain the old pin for retry.
      throw error;
    }
    if (revision(id) !== observedRevision || tabUrl(fresh) !== tabUrl(tab) || fresh.pinned !== tab.pinned || !ids.includes(id) || (pinned && ![...leases.values()].includes(id))) {
      if (pinned || (manualPinRevisions.get(id) || 0) > observedRevision) delete modelPinOwners[id];
      else modelPinOwners[id] = 'owned'; // A navigation race alone does not surrender our old pin.
      await persist();
      console.info('[pi-background] model-pin-update-raced-navigation-or-user', id); return;
    }
    expectedPins.set(id,pinned);
    try {
      const updated = await api.tabs.update(id,{pinned});
      if (pinned && updated.pinned) {
        if ((manualPinRevisions.get(id) || 0) > observedRevision) delete modelPinOwners[id];
        else modelPinOwners[id] = 'owned';
        try { await persist(); }
        catch (error) {
          // The durable pending record cannot authorize later unpinning. Keep the
          // same conservative state here; do not turn uncertain manual pins into ours.
          modelPinOwners[id] = 'pending';
          throw error;
        }
      }
      if (!pinned) { delete modelPinOwners[id]; await persist(); }
      console.info('[pi-background] model-pin-policy-updated', id, pinned);
    } catch (error) {
      expectedPins.delete(id);
      // An API failure that left the old pin intact is retryable, but never claim
      // a pin after a successful unpin with a failed ownership commit.
      if (!pinned && modelPinOwners[id] === 'pending') {
        const current = await api.tabs.get(id);
        if (current.pinned && (manualPinRevisions.get(id) || 0) <= observedRevision) { modelPinOwners[id] = 'owned'; await persist(); }
      }
      throw error;
    }
  }
  api.tabs.onActivated?.addListener(({tabId})=>{if(ids?.includes(tabId))surrendered.add(tabId);});
  api.tabs.onRemoved?.addListener(id=>{if(ids?.includes(id)){dropIdentity(id);ids=ids.filter(x=>x!==id);dirty=true;}});
  api.tabs.onUpdated.addListener((id, change) => {
    if (ids && !ids.includes(id)) return;
    // Status-only events may be restoration/startup noise, not a URL navigation.
    const navigation = Object.hasOwn(change,'url');
    const ownRetirement = navigation && expectedRetirements.has(id) && change.url === 'about:blank';
    if (navigation) {
      expectedRetirements.delete(id);
      if([...leases.values()].includes(id)&&!surrendered.has(id))lastUrls.set(id,change.url);
    }
    let manualPin = false;
    if (typeof change.pinned === 'boolean') {
      if (expectedPins.has(id) && expectedPins.get(id) === change.pinned) expectedPins.delete(id);
      else { expectedPins.delete(id); manualPin = true; }
    }
    if (!navigation && !manualPin) return; // Our own pin event cannot recurse.
    revisions.set(id,revision(id)+1);
    const observedRevision = revision(id);
    // Queue order matters: manual ownership is forgotten before any navigation policy.
    if (manualPin) manualPinRevisions.set(id,observedRevision);
    if (manualPin) void enqueue(() => forgetPin(id),'model-pin-manual-record-failed').catch(() => {});
    if (navigation && !manualPin && !ownRetirement) void enqueue(() => reconcilePin(id,observedRevision),'model-pin-navigation-failed').catch(() => {});
  });
  async function acquire(owner) {
    if (owner === undefined || owner === null) throw new Error('A background tab lease owner is required');
    await loadIdentity();
    const queryRevisions = new Map(revisions);
    const [tabs, targets] = await Promise.all([api.tabs.query({}), api.debugger.getTargets()]);
    const live = new Map(tabs.map(tab => [tab.id, tab]));
    if (leases.has(owner)) {
      const owned = live.get(leases.get(owner));
      if (!owned) throw new Error('Owned background tab was closed; reconnect to acquire another');
      return owned;
    }
    const remaining = ids.filter(id => live.has(id));
    if (remaining.length !== ids.length) {
      console.info('[pi-background] pruned closed pool identities', ids.length - remaining.length);
      for (const id of ids) if (!live.has(id)) dropIdentity(id);
      ids = remaining; dirty = true;
    }
    const reserved = new Set(leases.values());
    const attached = new Set(targets.filter(target => target.attached).map(target => target.tabId));
    const ownConnectionUrl = api.runtime.getURL('connect.html');
    let tab;
    const abandoned = [];
    for (const id of ids) {
      const candidate = live.get(id);
      const url = tabUrl(candidate);
      const origin = originOf(url, ownConnectionUrl);
      const fingerprint=await urlFingerprint(url);
      const reason = reserved.has(id) ? 'leased' : attached.has(id) ? 'debugger-attached' : candidate.active ? 'user-active' : candidate.discarded ? 'discarded' : candidate.pendingUrl ? 'navigating' :
        !(/^(https?:\/\/|about:blank$)/.test(url) || origin === 'connect') ? 'unsupported-page' :
        surrendered.has(id) ? 'foreign-navigation' :
        urlHashes[id] ? (urlHashes[id]===fingerprint?null:'foreign-navigation') :
        origins[id] !== undefined ? (origin === origins[id] && (origin==='about:blank'||origin==='connect') ? null : 'unrecorded-history') :
        (origin === 'about:blank' || origin === 'connect' ? null : 'unrecorded-history');
      // A tab someone else navigated is theirs now: drop the identity, never clear the page.
      if (reason === 'foreign-navigation' || reason === 'unrecorded-history') { abandoned.push(id); console.info('[pi-background] pool-tab-abandoned', id, reason, origin); continue; }
      if (reason) { console.info('[pi-background] pool-tab-not-idle', id, reason); continue; }
      tab = candidate; break;
    }
    if (abandoned.length) { ids = ids.filter(id => !abandoned.includes(id)); for (const id of abandoned) dropIdentity(id); dirty = true; }
    let allocationRevision;
    if (!tab) {
      const windows = await api.windows.getAll({windowTypes:['normal']});
      if (!windows.length) throw new Error('No existing normal browser window; refusing to launch a browser or window');
      tab = await api.tabs.create({windowId:(windows.find(w=>w.focused)||windows[0]).id,url:'about:blank',active:false,pinned:false});
      // Chromium can resolve create() before the initial navigation commits. Record
      // the lease baseline only after that commit; a later URL/pin race still fails.
      const blankReady = t => t.url === 'about:blank' && !t.pendingUrl && t.status === 'complete';
      const limit = Date.now() + 1500;
      try { while (!blankReady(tab)) {
        if (tab.active || tab.discarded || [tab.url,tab.pendingUrl].some(url=>url && url !== 'about:blank'))
          throw new Error('New background tab changed before its blank page committed; refusing to take it over');
        if (Date.now() >= limit) throw new Error('New background tab did not commit its blank page');
        await new Promise(resolve=>setTimeout(resolve,20));
        tab = await api.tabs.get(tab.id);
      }
      } catch(error) {
        const created=await api.tabs.get(tab.id).catch(()=>null);
        const targets=await api.debugger.getTargets();
        if(error.message==='New background tab did not commit its blank page'&&created&&!created.active&&[created.url,created.pendingUrl].every(url=>!url||url==='about:blank')&&!targets.some(t=>t.attached&&t.tabId===created.id))await api.tabs.remove(created.id);
        throw error;
      }
      ids.push(tab.id); origins[tab.id] = 'about:blank'; dirty = true;
      allocationRevision = revision(tab.id);
      console.info('[pi-background] created background pool tab; no idle owned tab', tab.id);
    } else allocationRevision = queryRevisions.get(tab.id) || 0;
    const allocationUrl = tabUrl(tab);
    // Persist even a newly created identity before granting a lease. On write
    // failure keep it in memory so a retry cannot create an orphan on every call.
    const handedOrigin = originOf(allocationUrl, ownConnectionUrl);
    if (origins[tab.id] !== handedOrigin) { origins[tab.id] = handedOrigin; dirty = true; }
    const fingerprint=await urlFingerprint(allocationUrl);
    if(urlHashes[tab.id]!==fingerprint){urlHashes[tab.id]=fingerprint;dirty=true;}
    if (dirty) await persist();
    const currentTargets = await api.debugger.getTargets();
    tab = await api.tabs.get(tab.id);
    if (tab.active) throw new Error('Background tab became user-active during allocation; refusing to take it over');
    if (tab.discarded || tab.pendingUrl || currentTargets.some(target => target.attached && target.tabId === tab.id))
      throw new Error('Background tab became busy during allocation; refusing to take it over');
    if (revision(tab.id) !== allocationRevision || tabUrl(tab) !== allocationUrl)
      throw new Error('Background tab navigated during allocation; refusing to take it over');
    if (tab.url?.split(/[?#]/,1)[0] === ownConnectionUrl) {
      // This acquire-only legacy migration must preserve every existing pin.
      expectedRetirements.add(tab.id);
      try { tab = await api.tabs.update(tab.id,{url:'about:blank'}); }
      catch (error) { expectedRetirements.delete(tab.id); throw error; }
      const retiredRevision = revision(tab.id);
      origins[tab.id] = 'about:blank'; await persist();
      const retiredTargets = await api.debugger.getTargets();
      tab = await api.tabs.get(tab.id);
      if (tab.active) throw new Error('Background tab became user-active during allocation; refusing to take it over');
      if (tab.discarded || retiredTargets.some(target => target.attached && target.tabId === tab.id))
        throw new Error('Background tab became busy during allocation; refusing to take it over');
      if (revision(tab.id) !== retiredRevision || tabUrl(tab) !== 'about:blank')
        throw new Error('Background tab navigated during allocation; refusing to take it over');
      console.info('[pi-background] retired idle legacy connection page', tab.id);
    }
    // Acquisition never changes pin state, including old policy pins and manual pins.
    // Origin was persisted before the final liveness check, so no storage await
    // can grant a lease after a user activation or navigation during that write.
    lastUrls.set(tab.id,tabUrl(tab));
    leases.set(owner, tab.id);
    console.info('[pi-background] leased background pool tab', tab.id);
    return tab;
  }
  return {
    acquire(owner) { return enqueue(() => acquire(owner),'pool-acquire-failed'); },
    resetForBrowserStart(){return enqueue(async()=>{
      await loadIdentity();ids=[];origins={};urlHashes={};modelPinOwners={};
      lastUrls.clear();surrendered.clear();revisions.clear();manualPinRevisions.clear();
      expectedPins.clear();expectedRetirements.clear();leases.clear();await persist();
    },'pool-browser-start-reset-failed');},
    release(owner) {
      if (!leases.has(owner)) return false;
      const tabId = leases.get(owner);
      console.info('[pi-background] released background pool tab', tabId);
      leases.delete(owner);
      // Capture before yielding; do not adopt a URL read after returning the lease.
      const url=lastUrls.get(tabId),handed=surrendered.has(tabId);
      return enqueue(async () => {
        if(!ids.includes(tabId))return true;
        if(handed||url===undefined){ids=ids.filter(x=>x!==tabId);dropIdentity(tabId);}
        else {origins[tabId]=originOf(url,api.runtime.getURL('connect.html'));urlHashes[tabId]=await urlFingerprint(url);}
        await persist();return true;
      },'release-record-failed');
    },
  };
}

export function createFixedTabStore(api = chrome, storage = tabIdentityStorage) {
  const isConnection = tab => tab.url?.split(/[?#]/, 1)[0] === api.runtime.getURL('connect.html');
  return {
    async ensure() {
      const saved = await storage.get();
      if (saved && typeof saved === 'object') {
        console.error('[pi-background] legacy fixed-tab code cannot consume pool identities; reload required');
        throw new Error('Background tab pool identity requires the updated extension; reload after active sessions disconnect');
      }
      let tab;
      if (Number.isInteger(saved)) {
        try { tab = await api.tabs.get(saved); }
        catch (error) { console.info('[pi-background] fixed-tab-missing; recovering', saved, error.message); }
      }
      if (!tab) {
        const candidates = (await api.tabs.query({})).filter(isConnection);
        // Preserve the active tab when migrating the old Welcome-page pile.
        tab = candidates.sort((a,b) => Number(b.active)-Number(a.active) || a.id-b.id)[0];
        if (!tab) {
          const windows = await api.windows.getAll({windowTypes:['normal']});
          if (!windows.length) throw new Error('No existing normal Thorium window; refusing to open a window');
          tab = await api.tabs.create({windowId:(windows.find(w=>w.focused)||windows[0]).id,url:'about:blank',active:false,pinned:false});
          console.info('[pi-background] created missing fixed tab', tab.id);
        }
        await storage.set(tab.id);
      }
      if (isConnection(tab)) {
        await api.tabs.update(tab.id,{url:'about:blank'});
        const deadline = Date.now()+5000;
        do {
          tab = await api.tabs.get(tab.id);
          if (tab.url==='about:blank' && tab.status!=='loading') break;
          if (Date.now()>=deadline) throw new Error('Fixed tab did not finish retiring its connection page');
          await new Promise(resolve=>setTimeout(resolve,25));
        } while (true);
      }
      return tab;
    },
  };
}

// Only stale extension-owned Welcome pages are disposable. Preserve every normal
// website and recheck each candidate to avoid closing a page the user navigated.
export async function retireConnectionPages(fixedTabId, api = chrome) {
  const ownUrl = api.runtime.getURL('connect.html');
  let removed = 0;
  for (const candidate of await api.tabs.query({url:ownUrl+'*'})) {
    if (candidate.id === fixedTabId) continue;
    let tab;
    try { tab = await api.tabs.get(candidate.id); }
    catch (error) { console.info('[pi-background] stale-page-already-gone', candidate.id, error.message); continue; }
    if (tab.url?.split(/[?#]/,1)[0] !== ownUrl || tab.active) {
      console.info('[pi-background] stale-page-preserved; active-or-navigated', candidate.id);
      continue;
    }
    await api.tabs.remove(tab.id);
    removed++;
  }
  console.info('[pi-background] retired stale connection pages', removed);
  return removed;
}
