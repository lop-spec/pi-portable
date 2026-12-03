import { isClineAgentInstalled, isOpenCodeAgentInstalled } from "@/lib/cline-agent";

// Whether this server can run Cline turns; the composer hides its agent switch otherwise.
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ installed: isClineAgentInstalled(), opencode: isOpenCodeAgentInstalled(), freehand: process.env.PI_DESKTOP_INTERNAL_BRIDGE === "1" && process.env.PI_WEB_FREEHAND === "1" }, { headers: { "Cache-Control": "no-store" } });
}
