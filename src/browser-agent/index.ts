import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { importFreshModule } from "./fresh-module.mjs";

const STEP_ACTIONS = ["open", "goto", "snapshot", "text", "eval", "click", "type", "press", "wait", "screenshot", "tabs", "select_tab", "new_tab", "close_tab", "handoff"] as const;
const ACTIONS = [...STEP_ACTIONS, "close", "batch"] as const;
const StepFields = {
  url: Type.Optional(Type.String({ maxLength: 4096, description: "Absolute http(s) URL; required by goto and optional for open/new_tab" })),
  ref: Type.Optional(Type.String({ maxLength: 32, description: "Element ref from the latest snapshot, for example f1e4" })),
  selector: Type.Optional(Type.String({ maxLength: 2000, description: "CSS selector when no snapshot ref is available" })),
  role: Type.Optional(Type.String({ maxLength: 80, description: "Accessible role such as button or textbox" })),
  name: Type.Optional(Type.String({ maxLength: 500, description: "Accessible name used with role" })),
  targetText: Type.Optional(Type.String({ maxLength: 1000, description: "Visible target text, or text filter used with selector" })),
  exact: Type.Optional(Type.Boolean({ description: "Use exact role/name/text matching; defaults to true" })),
  value: Type.Optional(Type.String({ maxLength: 100000, description: "Replacement text for action=type" })),
  expression: Type.Optional(Type.String({ maxLength: 20000, description: "JavaScript expression evaluated in the page; result must be JSON-serializable" })),
  maxChars: Type.Optional(Type.Integer({ minimum: 100, maximum: 200000, description: "Character cap for action=text; defaults to 60000" })),
  submit: Type.Optional(Type.Boolean({ description: "Press Enter after action=type" })),
  key: Type.Optional(Type.String({ maxLength: 100, description: "Playwright key chord for action=press, for example Enter or Control+A" })),
  milliseconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000, description: "Delay for action=wait when no target is supplied" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 60000, description: "Operation timeout; defaults to 30000" })),
  fullPage: Type.Optional(Type.Boolean({ description: "Capture the entire scrollable page for action=screenshot" })),
  tabIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 0, description: "For select_tab, use 0 (this session's single leased tab)." })),
};
const BrowserStep = Type.Object({ action: StringEnum(STEP_ACTIONS, { description: "Browser operation" }), ...StepFields }, { additionalProperties: false });
const BrowserParameters = Type.Object({
  action: StringEnum(ACTIONS, { description: "Browser operation" }),
  ...StepFields,
  steps: Type.Optional(Type.Array(BrowserStep, { minItems: 1, maxItems: 20, description: "Ordered steps for action=batch" })),
}, { additionalProperties: false });
function extensionDataRoot() {
  // A second pi-web instance (e.g. pi-chat) keeps its own PI_PORTABLE_DATA but must pair
  // with the same daily-browser extension, whose token lives in the first instance's data.
  if (process.env.PI_BROWSER_DATA_ROOT) return path.resolve(process.env.PI_BROWSER_DATA_ROOT);
  if (process.env.PI_PORTABLE_DATA) return path.resolve(process.env.PI_PORTABLE_DATA);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
}

export default async function browserAgentExtension(pi: ExtensionAPI) {
  const { ExtensionBrowserRuntime } = await importFreshModule(new URL("./extension-runtime.mjs", import.meta.url));
  const runtime = new ExtensionBrowserRuntime({ dataRoot: extensionDataRoot() });
  const browserName = runtime.browser.name; // Daily Jisu by default; an explicit local selection never falls back.
  pi.registerTool({
    name: "browser",
    label: `${browserName} Background Browser`,
    description: [
      `Operate the user's daily ${browserName} through a background-only fork of the official Playwright Extension CDP bridge. Reuse its login state without activating windows or tabs.`,
      "Never connect to native remote-debugging ports, copy website login data, or silently fall back to another browser.",
      "Actions: open/goto/snapshot/text/eval/click/type/press/wait/screenshot/tabs/select_tab/new_tab/close_tab/handoff/close/batch.",
      "action=handoff is the only action that shows a window: it brings this session's page to the foreground when the user must act themselves (login, captcha, payment or other confirmation). Call it only then, tell the user exactly what to do, and poll with text/eval until it is done; every other action stays invisible.",
      "action=batch runs steps in order in one call; after a step other than open/goto/new_tab/close_tab changes the page (URL change or reload), the remaining steps are skipped. Intermediate navigation/click/type/press/wait steps return only page URL and title; read steps and the last executed step return full output.",
      "Each session owns one fixed background tab. Reuse an idle managed tab; if all are leased, debugger-attached, or user-active, allocate another inactive tab in the same daily browser, never take over a busy tab. No tab groups or connection pages. new_tab navigates this session's tab; close_tab clears it; select_tab only accepts index 0. close releases the lease for later reuse.",
      "Prefer text or eval for reading; snapshot supplies refs (such as f1e4); screenshot is a visual fallback only.",
      "Use snapshot refs for click/type, otherwise selectors or accessible role/name. A login redirect alone does not identify its cause.",
      `Only http(s) and about:blank navigation is accepted. close disconnects the extension worker, retaining ${browserName} and its login state.`,
    ].join(" "),
    promptSnippet: `Read and operate logged-in webpages in daily ${browserName} through the background-only Playwright Extension`,
    promptGuidelines: [
      "Use browser through the installed background-only Playwright Extension. Never activate a window/tab (except action=handoff when the user must log in, solve a captcha or confirm) or use native remote-debugging windows.",
      "The browser extension token is machine-local; never print it, copy website credentials, or synchronize credentials to another machine.",
      `Prefer browser text/eval and snapshot refs. Do not infer login expiry from a redirect alone. Session shutdown only disconnects the MCP worker, never closes the user's ${browserName} process.`,
    ],
    parameters: BrowserParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      signal?.throwIfAborted();
      const abort = () => { void runtime.detach().catch(error => console.error('[browser] abort-detach-failed:', error.message)); };
      signal?.addEventListener('abort', abort, { once: true });
      try { return await runtime.execute(params, {}, signal); }
      finally { signal?.removeEventListener('abort', abort); }
    },
  });
  pi.registerCommand("browser-status", {
    description: "Show the official Playwright Extension connection status",
    handler: async (_args, ctx) => {
      const status = runtime.status();
      ctx.ui.notify(`browser active=${pi.getActiveTools().includes("browser")} running=${status.running} mode=${status.mode} broker=${status.brokerUrl} pid=${status.pid ?? "-"} profile=${status.profileDir} loadedHost=${status.runtimeCodeSha256}`, "info");
    },
  });
  pi.registerCommand("browser-close", {
    description: `Disconnect the extension worker without closing ${browserName}`,
    handler: async (_args, ctx) => {
      await runtime.detach();
      ctx.ui.notify(`Extension disconnected; ${browserName} and its login state retained.`, "info");
    },
  });
  pi.on("session_shutdown", async () => { await runtime.detach(); });
}
