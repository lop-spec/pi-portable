// Modified for Pi: one leased background tab per client, idle reuse, no foreground requests.
import {createFixedTabPool, retireConnectionPages} from '../pi-background-tab.mjs';
import {startBackgroundService,workerBridgeSource} from '../pi-background-service.mjs';
// Based on Microsoft Playwright Extension 0.4.0; original license and notices retained.
//#region src/relayConnection.ts
/**
* Copyright (c) Microsoft Corporation.
*
* Licensed under the Apache License, Version 2.0 (the "License");
* you may not use this file except in compliance with the License.
* You may obtain a copy of the License at
*
* http://www.apache.org/licenses/LICENSE-2.0
*
* Unless required by applicable law or agreed to in writing, software
* distributed under the License is distributed on an "AS IS" BASIS,
* WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
* See the License for the specific language governing permissions and
* limitations under the License.
*/
function debugLog(...args) {
	console.log("[Extension]", ...args);
}
var ALLOWED_CHROME_COMMANDS = /* @__PURE__ */ new Set([
	"chrome.debugger.attach",
	"chrome.debugger.detach",
	"chrome.debugger.sendCommand",
	"chrome.tabs.create",
	"chrome.tabs.remove"
]);
var CHROME_EVENT_METHODS = [
	"chrome.debugger.onEvent",
	"chrome.debugger.onDetach",
	"chrome.tabs.onCreated",
	"chrome.tabs.onRemoved"
];
var REATTACH_DELAY_MS = 150;
var REATTACH_VERIFY_MS = 2500;
var REATTACH_COOLDOWN_MS = 3e3;
var RelayConnection = class {
	_ws;
	_attachedTabs = /* @__PURE__ */ new Set();
	_hasEverAttached = false;
	_eventListeners = [];
	_closed = false;
	_closingPromise;
	_ownedTabId;
	_initialUrl;
	_lastUrl;
	_captureTargets = new Set();
	_explicitRecording = new Set();
	// A quiet page may still be exporting or streaming. A lease is not idle-page
	// authorization: never freeze it solely because no CDP command is in flight.
	_commands = new Set();
	_attaches = new Set();
	_handedOff = false;
	_onUserActivation = ({tabId}) => {
		if(tabId===this._ownedTabId && !this._handedOff && !this._closed)void this.close('User activated leased tab; no further actions');
	};
	_pendingReattach = /* @__PURE__ */ new Set();
	_recentReattach = /* @__PURE__ */ new Set();
	onclose;
	ontabattached;
	ontabdetached;
	get attachedTabs() {
		return this._attachedTabs;
	}
	constructor(ws) {
		this._ws = ws;
		this._installEventForwarders();
		this._ws.onmessage = this._onMessage.bind(this);
		this._ws.onclose = () => this._onClose();
	}
	didInitialize() {
		this._sendMessage({
			method: "extension.initialized",
			params: []
		});
	}
	close(message) {
		this._ws.close(1e3, message);
		return this._onClose();
	}
	setOwnedTab(tabId,initialUrl) {
		if (this._closed) throw new Error('Background connection is closed');
		if (!Number.isInteger(tabId) || tabId < 0 || (this._ownedTabId !== undefined && this._ownedTabId !== tabId)) throw new Error('Background connection must retain its owned tab');
		this._ownedTabId = tabId;this._initialUrl=initialUrl;this._lastUrl=initialUrl;
		chrome.tabs.onActivated.addListener(this._onUserActivation);
	}
	attachTab(tab) {
		if (this._closed || this._attachedTabs.has(tab.id)) return;
		this._sendMessage({
			method: "chrome.tabs.onCreated",
			params: [tab]
		});
	}
	detachTab(tabId) {
		if (this._closed || !this._attachedTabs.has(tabId)) return;
		chrome.debugger.detach({ tabId }).catch((error) => {
			debugLog("Error detaching tab:", error);
		});
		this._notifyTabDetached(tabId);
		this._sendMessage({
			method: "chrome.debugger.onDetach",
			params: [{ tabId }, "target_closed"]
		});
		this._checkLastTabDetached();
	}
	_notifyTabAttached(tabId) {
		this._attachedTabs.add(tabId);
		this._hasEverAttached = true;
		this._pendingReattach.delete(tabId);
		this.ontabattached?.(tabId);
	}
	_notifyTabDetached(tabId) {
		this._attachedTabs.delete(tabId);
		this.ontabdetached?.(tabId);
	}
	_installEventForwarders() {
		for (const fullMethod of CHROME_EVENT_METHODS) {
			const target = resolveChromeMember(fullMethod);
			const listener = (...args) => this._onChromeEvent(fullMethod, args);
			target.obj[target.name].addListener(listener);
			this._eventListeners.push({ remove: () => target.obj[target.name].removeListener(listener) });
		}
	}
	_onClose() {
		if (this._closed) return this._closingPromise;
		this._closed = true;
		chrome.tabs.onActivated.removeListener(this._onUserActivation);

		this._pendingReattach.clear();
		this._recentReattach.clear();
		for (const l of this._eventListeners) l.remove();
		this._eventListeners = [];
		this._closingPromise = (async () => {
			// Await ownership acquisition only, never page evaluations which detach
			// itself must cancel. A late attach is detached before its promise settles.
			await Promise.allSettled([...this._attaches]);
			await Promise.all([...this._attachedTabs].map(async tabId => {
				try { await chrome.debugger.detach({ tabId }); }
				catch (error) { console.warn('[pi-background] close-detach-failed; allocator will recheck debugger occupancy', tabId, error.message); }
				finally { this._notifyTabDetached(tabId); }
			}));
			await this.onclose?.();
		})();
		return this._closingPromise;
	}
	_checkLastTabDetached() {
		if (this._hasEverAttached && this._attachedTabs.size === 0 && this._pendingReattach.size === 0) this.close("All controlled tabs detached");
	}
	_onChromeEvent(fullMethod, args) {
		const tabId = this._tabIdForEventArgs(fullMethod, args);
		if (tabId === void 0 || !this._attachedTabs.has(tabId)) return;
		if(fullMethod==='chrome.debugger.onEvent'){
      if(args[1]==='Page.frameNavigated'&&!args[2]?.frame?.parentId)this._lastUrl=args[2]?.frame?.url;
      const key=args[0]?.sessionId??'';
      if(args[1]==='Page.screencastFrame'&&this._captureTargets.has(key)&&!this._explicitRecording.has(key)){
        void chrome.debugger.sendCommand(args[0],'Page.screencastFrameAck',{sessionId:args[2].sessionId}).catch(()=>{});return;
      }
    }
		this._sendMessage({
			method: fullMethod,
			params: args
		});
		if (fullMethod === "chrome.debugger.onDetach") {
			const reason = args[1];
			this._notifyTabDetached(tabId);
			if (reason === "target_closed" && this._maybeScheduleReattach(tabId)) return;
			this._checkLastTabDetached();
		}
	}
	_maybeScheduleReattach(tabId) {
		if (this._closed) return false;
		if (this._recentReattach.has(tabId)) {
			debugLog(`Not re-attaching tab ${tabId}: re-detached within ${REATTACH_COOLDOWN_MS}ms`);
			return false;
		}
		this._recentReattach.add(tabId);
		setTimeout(() => this._recentReattach.delete(tabId), REATTACH_COOLDOWN_MS);
		this._pendingReattach.add(tabId);
		setTimeout(() => void this._tryReattach(tabId), REATTACH_DELAY_MS);
		return true;
	}
	_reattachAborted(tabId) {
		return this._closed || !this._pendingReattach.has(tabId);
	}
	async _tryReattach(tabId) {
		if (this._reattachAborted(tabId)) return;
		let tab;
		try {
			tab = await chrome.tabs.get(tabId);
		} catch {
			this._pendingReattach.delete(tabId);
			this._checkLastTabDetached();
			return;
		}
    const targets=await chrome.debugger.getTargets();
    if(tab.active||tab.pendingUrl||tab.url!==this._lastUrl||targets.some(t=>t.attached&&t.tabId===tabId)){
      this._pendingReattach.delete(tabId);this._checkLastTabDetached();return;
    }
		if (this._reattachAborted(tabId)) return;
		if (this._attachedTabs.has(tabId)) {
			this._pendingReattach.delete(tabId);
			return;
		}
		this.attachTab(tab);
		setTimeout(() => {
			if (this._reattachAborted(tabId)) return;
			this._pendingReattach.delete(tabId);
			if (!this._attachedTabs.has(tabId)) this._checkLastTabDetached();
		}, REATTACH_VERIFY_MS);
	}
	_tabIdForEventArgs(fullMethod, args) {
		switch (fullMethod) {
			case "chrome.debugger.onEvent":
			case "chrome.debugger.onDetach": return args[0]?.tabId;
			case "chrome.tabs.onCreated": return args[0].openerTabId;
			case "chrome.tabs.onRemoved": return args[0];
		}
	}
	_onMessage(event) {
		this._onMessageAsync(event).catch((e) => debugLog("Error handling message:", e));
	}
	async _onMessageAsync(event) {
		let message;
		try {
			message = JSON.parse(event.data);
		} catch (error) {
			debugLog('Invalid relay JSON', {code:'PARSE_ERROR'});
			this._sendError(-32700, `Error parsing message: ${error.message}`);
			return;
		}
		const response = { id: message.id };
		try {
			response.result = await this._handleCommand(message);
		} catch (error) {
			debugLog('Relay command failed', {method:message.method,command:message.params?.[1],code:error.code??'COMMAND_FAILED'});
			response.error = error.message;
		}
		this._sendMessage(response);
	}
	async _handleCommand(message) {
		if (this._closed) throw new Error('Background connection is closed');
		if (!ALLOWED_CHROME_COMMANDS.has(message.method)) throw new Error(`Unknown method: ${message.method}`);
		const args = message.params ?? [];
		if (["chrome.tabs.create", "chrome.tabs.remove"].includes(message.method)) {
			console.warn("[pi-background] blocked tab lifecycle command in single-tab mode", message.method);
			throw new Error("Single fixed-tab mode: use navigation to reuse the current tab; disconnect instead of closing it");
		}
		if (!Number.isInteger(this._ownedTabId) || args[0]?.tabId !== this._ownedTabId) {
			console.warn('[pi-background] rejected command outside leased tab', message.method);
			throw new Error('Background command must target this connection\'s owned tab');
		}
		if (message.method === "chrome.debugger.sendCommand" && ["Target.createTarget", "Target.closeTarget", "Page.close"].includes(args[1])) {
			console.warn("[pi-background] blocked CDP tab lifecycle command", args[1]);
			throw new Error("Single fixed-tab mode: creating or closing tabs is disabled");
		}
		const explicitHandoff = args[1] === 'Runtime.evaluate' ? args[2]?.expression : args[1] === 'Runtime.callFunctionOn' && args[2]?.returnByValue === true ? args[2]?.arguments?.[3]?.value : null;
		if(message.method==='chrome.debugger.sendCommand'&&explicitHandoff==='/* pi-extension-build-v1 */ 0'){
      const bytes=new TextEncoder().encode(RelayConnection.toString()+createFixedTabPool.toString()+startBackgroundService.toString()+workerBridgeSource());
      const codeSha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
      return {result:{type:'string',value:JSON.stringify({version:chrome.runtime.getManifest().version,build:'thorium-cdp-20261203-2',codeSha256,tabId:this._ownedTabId,leaseOpen:!this._closed})}};
    }
    if(message.method==='chrome.debugger.sendCommand'&&explicitHandoff==='/* pi-explicit-extension-reload-v1 */ 0'){
      // Authenticated operator request, never an ordinary page expression. The
      // installer reads a new connection/build afterwards; this is not its receipt.
      setTimeout(()=>chrome.runtime.reload(),0);
      return {result:{type:'string',value:'extension-reload-requested'}};
    }
		if (message.method === 'chrome.debugger.sendCommand' && typeof explicitHandoff === 'string' && explicitHandoff.trim() === '/* pi-explicit-handoff-v1 */ 0') {
			// The stock Playwright focus commands are also sent by ordinary tools, so
			// only the explicit handoff request can activate the current owned tab.
			const pending = (async () => {
				if (!this._attachedTabs.has(this._ownedTabId) || this._closed) throw new Error('No live lease for handoff');
				this._handedOff=true; // Only this explicit branch may retain a foreground lease.
				const tab = await chrome.tabs.get(this._ownedTabId);
				if (this._closed) throw new Error('Background connection is closed');
				if ((await chrome.windows.get(tab.windowId)).state === 'minimized')
					await chrome.windows.update(tab.windowId, {state:'normal'});
				await chrome.tabs.update(tab.id, {active:true});
				await chrome.windows.update(tab.windowId, {focused:true});
				const current = await chrome.tabs.get(tab.id);
				const window = await chrome.windows.get(tab.windowId);
				if (!current.active || !window.focused) throw new Error('Browser did not confirm foreground handoff');
				return {result:{type:'string',value:'pi-thorium-handoff-confirmed'}};
			})();
			this._commands.add(pending);
			try { return await pending; } catch(error) { this._handedOff=false;throw new Error('Handoff incomplete; window/tab may already be visible: '+error.message); } finally { this._commands.delete(pending); }
		}
		if (message.method === "chrome.debugger.sendCommand" && ["Page.bringToFront", "Target.activateTarget"].includes(args[1])) {
			console.info("[pi-background] suppressed foreground command", args[1]);
			return {};
		}
		const capture = message.method === 'chrome.debugger.sendCommand' && args[1] === 'Page.captureScreenshot';
		const attaching=message.method==='chrome.debugger.attach';
		const pending = (async ()=>{
			if(attaching){
				const current=await chrome.tabs.get(this._ownedTabId);
				if(current.active||current.pendingUrl||this._closed||!this._hasEverAttached&&this._initialUrl!==undefined&&current.url!==this._initialUrl)throw Error('Leased tab became active, navigating or closed before attach');
			}
			const result=await (capture ? this._captureWithoutFocus(args) : invokeChromeMethod(message.method,args));
      if(message.method==='chrome.debugger.sendCommand'){
        const key=args[0]?.sessionId??'';
        if(args[1]==='Page.startScreencast')this._explicitRecording.add(key);
        if(args[1]==='Page.stopScreencast')this._explicitRecording.delete(key);
      }
			if(attaching){
				if(this._closed){await chrome.debugger.detach({tabId:this._ownedTabId});throw Error('Connection closed during attach');}
				this._notifyTabAttached(this._ownedTabId);
			}
			return result;
		})();
		this._commands.add(pending);if(attaching)this._attaches.add(pending);
		try { return (await pending) ?? {}; }
		finally { this._commands.delete(pending);this._attaches.delete(pending); }
	}
	async _captureWithoutFocus(args) {
		// An inactive Chromium tab may not produce a frame for captureScreenshot.
		// A temporary low-resolution screencast wakes its compositor without
		// activating a tab. Leave the screenshot's original dimensions intact.
		const target=args[0],key=target.sessionId??'';
    if(this._explicitRecording.has(key))return invokeChromeMethod('chrome.debugger.sendCommand',args);
    this._captureTargets.add(key);
		let timer;
		const operation=(async()=>{
			try {
				await chrome.debugger.sendCommand(target,'Page.startScreencast',{format:'jpeg',quality:20,maxWidth:64,maxHeight:64});
				if(this._closed)throw Error('Connection closed before screenshot');
				return await invokeChromeMethod('chrome.debugger.sendCommand',args);
			} finally { await chrome.debugger.sendCommand(target,'Page.stopScreencast').catch(()=>{});this._captureTargets.delete(key); }
		})();
		try {
			return await Promise.race([operation,new Promise((_,reject)=>{
				timer=setTimeout(()=>{void this.close('Screenshot deadline; no replay');reject(new Error('Session closed: background screenshot deadline exceeded; outcome unknown'));},4200);
			})]);
		} finally { clearTimeout(timer); }
	}
	_sendError(code, message) {
		this._sendMessage({ error: {
			code,
			message
		} });
	}
	_sendMessage(message) {
		if (this._ws.readyState === WebSocket.OPEN) this._ws.send(JSON.stringify(message));
	}
};
function resolveChromeMember(fullMethod) {
	const parts = fullMethod.split(".");
	if (parts[0] !== "chrome" || parts.length < 3) throw new Error(`Invalid chrome method: ${fullMethod}`);
	let obj = chrome;
	for (let i = 1; i < parts.length - 1; i++) {
		obj = obj?.[parts[i]];
		if (obj === void 0) throw new Error(`Unknown chrome path: ${parts.slice(0, i + 1).join(".")}, calling ${fullMethod}`);
	}
	return {
		obj,
		name: parts[parts.length - 1]
	};
}
async function invokeChromeMethod(fullMethod, args) {
	const { obj, name } = resolveChromeMember(fullMethod);
	const fn = obj[name];
	if (typeof fn !== "function") throw new Error(`Not a function: ${fullMethod}`);
	return await fn.apply(obj, args);
}
//#endregion
//#region src/pendingConnection.ts
/**
* Copyright (c) Microsoft Corporation.
*
* Licensed under the Apache License, Version 2.0 (the "License");
* you may not use this file except in compliance with the License.
* You may obtain a copy of the License at
*
* http://www.apache.org/licenses/LICENSE-2.0
*
* Unless required by applicable law or agreed to in writing, software
* distributed under the License is distributed on an "AS IS" BASIS,
* WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
* See the License for the specific language governing permissions and
* limitations under the License.
*/
var PendingConnections = class {
	_map = /* @__PURE__ */ new Map();
	constructor() {
		chrome.tabs.onRemoved.addListener((tabId) => this._map.delete(tabId));
	}
	create(selectorTabId, mcpRelayUrl) {
		this._map.set(selectorTabId, mcpRelayUrl);
	}
	has(selectorTabId) {
		return this._map.has(selectorTabId);
	}
	async take(selectorTabId) {
		const mcpRelayUrl = this._map.get(selectorTabId);
		if (mcpRelayUrl === void 0) return void 0;
		this._map.delete(selectorTabId);
		return openRelayConnection(mcpRelayUrl);
	}
};
async function openRelayConnection(mcpRelayUrl) {
	let socket, timer;
	try {
		socket = new WebSocket(mcpRelayUrl);
		await new Promise((resolve, reject) => {
			socket.onopen = () => resolve();
			socket.onerror = () => reject(new Error("WebSocket error"));
			socket.onclose = () => reject(new Error("WebSocket closed before initialization"));
			timer = setTimeout(() => reject(new Error("Connection timeout")), 5e3);
		});
		return new RelayConnection(socket);
	} catch (error) {
		socket?.close();
		const message = `Failed to connect to MCP relay: ${error.message}`;
		debugLog(message);
		throw new Error(message);
	} finally { clearTimeout(timer); }
}
//#endregion
//#region src/connectedTabGroup.ts
/**
* Copyright (c) Microsoft Corporation.
*
* Licensed under the Apache License, Version 2.0 (the "License");
* you may not use this file except in compliance with the License.
* You may obtain a copy of the License at
*
* http://www.apache.org/licenses/LICENSE-2.0
*
* Unless required by applicable law or agreed to in writing, software
* distributed under the License is distributed on an "AS IS" BASIS,
* WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
* See the License for the specific language governing permissions and
* limitations under the License.
*/
var PLAYWRIGHT_GROUP_TITLE = "Playwright";
var PLAYWRIGHT_GROUP_TITLE_PREFIX = `${PLAYWRIGHT_GROUP_TITLE} · `;
var PLAYWRIGHT_GROUP_COLORS = [
	"green",
	"blue",
	"purple",
	"orange",
	"pink",
	"cyan",
	"yellow",
	"red"
];
var NON_DEBUGGABLE_SCHEMES = [
	"chrome:",
	"edge:",
	"devtools:"
];
var CONNECTED_BADGE = {
	text: "✓",
	color: "#4CAF50",
	title: "Connected to Playwright client"
};
function isNonDebuggableUrl(url) {
	return !!url && NON_DEBUGGABLE_SCHEMES.some((s) => url.startsWith(s));
}
function uniqueGroupStyle(clientName, taken) {
	const titles = new Set(taken.map((style) => style.title));
	const base = PLAYWRIGHT_GROUP_TITLE_PREFIX + (clientName || "unknown");
	let title = base;
	for (let i = 2; titles.has(title); i++) title = `${base} (${i})`;
	const colors = new Set(taken.map((style) => style.color));
	const color = PLAYWRIGHT_GROUP_COLORS.find((candidate) => !colors.has(candidate)) ?? PLAYWRIGHT_GROUP_COLORS[0];
	return {
		title,
		color
	};
}
var ConnectedTabGroup = class {
	clientName;
	groupStyle;
	_connection;
	_isTabReserved;
	_groupId = null;
	_groupTabIds = /* @__PURE__ */ new Set();
	_onTabUpdatedListener;
	_onTabRemovedListener;
	onclose;
	constructor(connection, selectedTab, clientName, groupStyle, isTabReserved) {
		this.clientName = clientName;
		this.groupStyle = groupStyle;
		this._isTabReserved = isTabReserved;
		this._connection = connection;
		this._connection.setOwnedTab(selectedTab.id,selectedTab.url);
		this._connection.onclose = () => this._onConnectionClose();
		this._connection.ontabattached = (tabId) => this._onTabAttached(tabId);
		this._connection.ontabdetached = (tabId) => this._onTabDetached(tabId);
		this._onTabUpdatedListener = this._onTabUpdated.bind(this);
		this._groupTabIds.add(selectedTab.id); // Logical ownership only; never a Chrome tab group.
		this._onTabRemovedListener = this._onTabRemoved.bind(this);
		chrome.tabs.onUpdated.addListener(this._onTabUpdatedListener);
		chrome.tabs.onRemoved.addListener(this._onTabRemovedListener);
		this._connection.attachTab(selectedTab);
		this._connection.didInitialize();
	}
	connectedTabIds() {
		return [...new Set([...this._groupTabIds, ...this._connection.attachedTabs])];
	}
	close(reason) {
		return this._connection.close(reason);
	}
	releaseTab(tabId) {
		if (!this._groupTabIds.has(tabId) && !this._connection.attachedTabs.has(tabId)) return;
		this._groupTabIds.delete(tabId);
		this._connection.detachTab(tabId);
	}
	_onTabUpdated(tabId, changeInfo, tab) {
		if (changeInfo.url === void 0) return;
    // Badge follows attach/detach only. URL updates neither repaint identical
    // state nor bypass the checked reconnect path.
    if(this._connection.attachedTabs.has(tabId))this._connection._lastUrl=changeInfo.url;
	}
	_onTabRemoved(tabId) {
		this._groupTabIds.delete(tabId);
	}
	_onTabAttached(tabId) {
		this._updateBadge(tabId, CONNECTED_BADGE);
		this._addTabToGroup(tabId);
	}
	_onTabDetached(tabId) {
		this._updateBadge(tabId, { text: "" });
	}
	async _onConnectionClose() {
		chrome.tabs.onUpdated.removeListener(this._onTabUpdatedListener);
		chrome.tabs.onRemoved.removeListener(this._onTabRemovedListener);
		this._groupTabIds.clear();
		// The fixed tab remains open and ungrouped across disconnects.
		await this.onclose?.();
	}
	async _updateBadge(tabId, { text, color, title }) {
		try {
			await Promise.all([
				chrome.action.setBadgeText({
					tabId,
					text
				}),
				chrome.action.setTitle({
					tabId,
					title: title || ""
				}),
				color ? chrome.action.setBadgeBackgroundColor({
					tabId,
					color
				}) : Promise.resolve()
			]);
		} catch (error) {}
	}
	async _addTabToGroup(tabId) {
		// Retain upstream logical ownership/reattach semantics without tabGroups APIs.
		this._groupTabIds.add(tabId);
	}
};
async function ungroupTabs(tabIds) {
	try {
		await retryOnDrag(() => chrome.tabs.ungroup(tabIds));
	} catch (error) {
		debugLog("Error ungrouping tabs:", error);
	}
}
async function retryOnDrag(fn) {
	const delays = [
		0,
		100,
		200,
		400,
		800
	];
	let lastError;
	for (const delay of delays) {
		if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
		try {
			await fn();
			return;
		} catch (error) {
			if (!error?.message?.includes("user may be dragging a tab")) throw error;
			lastError = error;
		}
	}
	throw lastError;
}
//#endregion
//#region src/background.ts
/**
* Copyright (c) Microsoft Corporation.
*
* Licensed under the Apache License, Version 2.0 (the "License");
* you may not use this file except in compliance with the License.
* You may obtain a copy of the License at
*
* http://www.apache.org/licenses/LICENSE-2.0
*
* Unless required by applicable law or agreed to in writing, software
* distributed under the License is distributed on an "AS IS" BASIS,
* WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
* See the License for the specific language governing permissions and
* limitations under the License.
*/
var PlaywrightExtension = class {
	_connections = /* @__PURE__ */ new Map();
	_lastConnectionId = 0;

	_fixedTabs = createFixedTabPool();
	_backgroundRequests = new Map();
	_startup = Promise.resolve();
	constructor() {
		chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
    chrome.runtime.onStartup?.addListener(()=>{this._startup=this._fixedTabs.resetForBrowserStart();this._startup.catch(()=>console.error('[pi-background] browser-start identity reset failed'));});

		startBackgroundService(invitation => this._connectBackground(invitation),async ({relayUrl})=>{
      const pending=this._backgroundRequests.get(relayUrl);if(!pending)return;
      const result=await pending;const group=this._connections.get(result.connectionId);
      if(group)await group.close('Invitation not acknowledged');
    });
	}
	_connectBackground(invitation) {
		const key = invitation.relayUrl;
		if (this._backgroundRequests.has(key)) {
			console.info('[pi-background] duplicate invitation reused its existing connection');
			return this._backgroundRequests.get(key);
		}
		const pending = this._openBackground(invitation).catch(error => {
			this._backgroundRequests.delete(key);
			throw error;
		});
		this._backgroundRequests.set(key, pending);
		return pending;
	}
	async _openBackground({relayUrl, clientName}) {
		const id = ++this._lastConnectionId;
		let connection;
		try {

      await this._startup;
			const tab = await this._fixedTabs.acquire(id);
			connection = await openRelayConnection(relayUrl);
			// Keep live page work running even when this client sends no commands.
			const group = new ConnectedTabGroup(connection, tab, clientName, {}, tabId => this._connectedTabIds().has(tabId));
			group.onclose = async () => {
				this._connections.delete(id);
				this._backgroundRequests.delete(relayUrl);
				await this._fixedTabs.release(id);
			};
			this._connections.set(id, group);
			console.info('[pi-background] connected to leased tab without activation or grouping', tab.id);
			return {success:true, tabId:tab.id,connectionId:id};
		} catch (error) {
			await connection?.close('Background connection failed');
			this._fixedTabs.release(id);
			throw error;
		}
	}
	_onMessage(message, sender, sendResponse) {
		switch (message.type) {
			case "pi-connection-pinning-ready":
				sendResponse({ ready: true });
				return false;
			case "connectionRequested":
			case "connectToTab":
				console.info("[pi-background] retired connection-page request rejected");
				sendResponse({success:false,error:"Connection pages are retired; use the fixed-tab background bridge"});
				return false;
			case "getTabs":
				this._getTabs(sender.tab?.id).then((tabs) => sendResponse({
					success: true,
					tabs,
					currentTabId: sender.tab?.id
				}), (error) => sendResponse({
					success: false,
					error: error.message
				}));
				return true;
			case "getConnectionStatus":
				sendResponse({ connections: [...this._connections].map(([id, group]) => ({
					id,
					clientName: group.clientName,
					connectedTabIds: group.connectedTabIds()
				})) });
				return false;
			case "disconnect": {
				const group=this._connections.get(message.connectionId);
				if(!group){sendResponse({success:false,error:'Connection not found'});return false;}
				group.close('User disconnected').then(()=>sendResponse({success:true,closed:true}),()=>sendResponse({success:false,error:'Disconnect did not complete'}));
				return true;
			}
			case "keepalive": return false;
		}
	}
	async _getTabs(selectorTabId) {
		const tabs = await chrome.tabs.query({});
		const connectedTabIds = this._connectedTabIds();
		return tabs.filter((tab) => !isNonDebuggableUrl(tab.url) && (tab.id === selectorTabId || !connectedTabIds.has(tab.id)));
	}
	_connectedTabIds() {
		return new Set([...this._connections.values()].flatMap((group) => group.connectedTabIds()));
	}
};
new PlaywrightExtension();
//#endregion
