// Horizon's MCP server. Lets Claude (or another MCP client) read and change your tasks, as another synced device.
//
//   HORIZON_URL    the server, e.g. http://127.0.0.1:4320 or https://yourpc.your-tailnet.ts.net (default the former)
//   HORIZON_TOKEN  an app token: in Horizon, account menu → Connected apps → Connect an app
//
// Run with Node 22.18 or newer: `node mcp/horizon-mcp.ts`. It speaks MCP over stdin/stdout.
import { horizonTools } from "./tools.ts";
import { serveStdio } from "./protocol.ts";

const token = process.env.HORIZON_TOKEN?.trim();
const baseUrl = (process.env.HORIZON_URL?.trim() || "http://127.0.0.1:4320").replace(/\/+$/, "");
if (!token) {
  console.error("Set HORIZON_TOKEN to an app token. Create one in Horizon: account menu → Connected apps → Connect an app.");
  process.exit(1);
}

const tools = horizonTools({ token, baseUrl });
serveStdio({
  name: "horizon",
  version: "1.0.0",
  tools,
  instructions:
    "Horizon is the user's GTD task manager (inbox, projects, actions, tags, defer and due dates, repeats, weekly review). " +
    "Listings show each action's short [ref]; pass it as `id`. Prefer list_actions view=available or forecast to see what to do now. " +
    "add_action accepts quick-entry syntax (@tag !due ^defer * #project ~repeat). Changes sync to the user's other devices immediately, " +
    "so confirm with the user before deleting or changing many things at once.",
});
process.stdin.on("end", () => { tools.close(); process.exit(0); });
