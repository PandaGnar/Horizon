import { useEffect, useRef, useState, type FormEvent } from "react";
import { connectApp, listApps, loadSession, revokeApp, type ConnectedApp } from "../api.ts";
import { fmtShort, toDateStr } from "../dates.ts";

const when = (ms: number) => {
  const today = toDateStr(new Date());
  const day = toDateStr(new Date(ms));
  return day === today ? "today" : fmtShort(day);
};

/** Tools signed in to this account with their own token (the MCP server): connect one, see them, revoke them. */
export function AppsDialog({ onClose }: { onClose: () => void }) {
  const token = loadSession()?.token ?? "";
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [name, setName] = useState("Claude");
  const [created, setCreated] = useState<{ app: ConnectedApp; token: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const refresh = () => listApps(token).then(setApps, e => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => { refresh(); nameRef.current?.focus(); }, []);

  async function connect(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setCreated(await connectApp(token, name.trim()));
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  async function revoke(app: ConnectedApp) {
    if (!confirm(`Revoke “${app.name}”? It stops working at once.`)) return;
    setError(null);
    try {
      await revokeApp(token, app.id);
      if (created?.app.id === app.id) setCreated(null);
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }
  async function copy(what: string, label: string) {
    try { await navigator.clipboard.writeText(what); setCopied(label); setTimeout(() => setCopied(null), 2000); }
    catch { setError("Couldn't copy. Select the text and copy it by hand."); }
  }

  const url = window.location.origin;
  const config = created && JSON.stringify({
    mcpServers: { horizon: { command: "node", args: ["/path/to/horizon/mcp/horizon-mcp.ts"], env: { HORIZON_URL: url, HORIZON_TOKEN: created.token } } },
  }, null, 2);

  return (
    <div className="palette-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <div className="palette dialog apps" role="dialog" aria-modal="true" aria-labelledby="apps-title">
        <h2 id="apps-title">Connected apps</h2>
        <p>Tools like Claude can read and change your tasks through Horizon's MCP server. Each gets its own token, which you can revoke here. It can't change your password or manage other sign-ins.</p>

        {created && config && (
          <div className="apps-token" role="status">
            <strong>Token for “{created.app.name}”.</strong> Copy it now: it won't be shown again.
            <div className="row">
              <code aria-label="App token">{created.token}</code>
              <button type="button" className="btn" onClick={() => copy(created.token, "token")}>{copied === "token" ? "Copied" : "Copy"}</button>
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <span style={{ flex: 1 }}>Claude Desktop config (change the path to where Horizon is):</span>
              <button type="button" className="btn" onClick={() => copy(config, "config")}>{copied === "config" ? "Copied" : "Copy"}</button>
            </div>
            <pre>{config}</pre>
          </div>
        )}

        <form className="apps-new" onSubmit={connect}>
          <input ref={nameRef} aria-label="App name" maxLength={60} required value={name} onChange={e => setName(e.target.value)} placeholder="App name, e.g. Claude Desktop" />
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>{busy ? "Connecting…" : "Connect an app"}</button>
        </form>

        {apps === null ? <p>Loading…</p>
          : apps.length === 0 ? <p>No apps connected yet.</p>
          : (
            <ul className="apps-list" aria-label="Connected apps">
              {apps.map(a => (
                <li key={a.id}>
                  <div className="who"><strong>{a.name}</strong><span>Connected {when(a.createdAt)} · last used {when(a.lastUsed)}</span></div>
                  <button type="button" className="btn danger" onClick={() => revoke(a)} aria-label={`Revoke ${a.name}`}>Revoke</button>
                </li>
              ))}
            </ul>
          )}
        {error && <div className="error" role="alert">{error}</div>}
        <div className="dialog-actions"><button type="button" className="btn" onClick={onClose}>Done</button></div>
      </div>
    </div>
  );
}
