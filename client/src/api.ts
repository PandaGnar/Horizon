export interface User { id: string; email: string }
export interface Session { token: string; user: User }

export const SESSION_KEY = "horizon-session";
const KEY = SESSION_KEY;

export function loadSession(): Session | null {
  try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch { return null; }
}

export function saveSession(s: Session | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch { /* storage unavailable; session lasts for this tab only */ }
}

async function post(path: string, body: unknown, token?: string) {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach the sync server. Check that it's running.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `The server answered with status ${res.status}.`);
  return json;
}

export const authenticate = (mode: "login" | "signup", email: string, password: string): Promise<Session> =>
  post(`/api/${mode}`, { email, password });

export async function getConfig(): Promise<{ signup: boolean } | null> {
  try { return await (await fetch("/api/config")).json(); } catch { return null; }
}

export async function logout(token: string) {
  try { await post("/api/logout", {}, token); } catch { /* signing out locally is enough */ }
}

/** Ends every session for this account, on every device (including this one). */
export const logoutEverywhere = (token: string): Promise<{ ok: true }> => post("/api/logout-all", {}, token);

/** Changes the password; every other session ends. Returns a fresh session for this device. */
/** A named sign-in for a tool such as the MCP server. */
export interface ConnectedApp { id: string; name: string; createdAt: number; lastUsed: number }

async function get(path: string, token: string) {
  let res: Response;
  try { res = await fetch(path, { headers: { authorization: `Bearer ${token}` } }); }
  catch { throw new Error("Can't reach the sync server. Check that it's running."); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `The server answered with status ${res.status}.`);
  return json;
}
export const listApps = async (token: string): Promise<ConnectedApp[]> => (await get("/api/apps", token)).apps;
export const connectApp = (token: string, name: string): Promise<{ app: ConnectedApp; token: string }> => post("/api/apps", { name }, token);
export const revokeApp = (token: string, id: string): Promise<{ ok: true }> => post("/api/apps/revoke", { id }, token);

export const changePassword = (token: string, current: string, next: string): Promise<Session> =>
  post("/api/password", { current, next }, token);

/** Starts a Claude chat for an action on the server's computer (Claude Code with Remote Control); → its claude.ai link. */
export const startClaudeChat = (token: string, action: { title: string; note: string; project?: string; goal?: string }): Promise<{ url: string }> =>
  post("/api/claude-chat", action, token);
