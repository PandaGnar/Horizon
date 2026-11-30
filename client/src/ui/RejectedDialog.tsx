import { useApp } from "./ctx.ts";

/** Items the server refused. They exist only on this device until fixed or retried. */
export function RejectedDialog({ onClose }: { onClose: () => void }) {
  const app = useApp();
  const items = app.store.rejectedRecords();
  return (
    <div className="palette-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <div className="palette dialog" role="dialog" aria-modal="true" aria-labelledby="rej-title">
        <h2 id="rej-title">Items that couldn't sync</h2>
        <p>The server refused these, so they're only on this device. Editing one, or retrying, sends it again.
          {app.store.status.message ? ` Last reason: ${app.store.status.message}` : ""}</p>
        {items.length === 0
          ? <p>Nothing is waiting. Everything has synced.</p>
          : <ul className="rejected-list">
              {items.map(r => (
                <li key={r.id}>
                  <button className="link" onClick={() => { onClose(); if (r.type === "task") app.select(r.id); else if (r.type === "project") app.go({ kind: "project", id: r.id }); }}>
                    {r.title || `Untitled ${r.type}`}
                  </button>
                  <span className="hint">{r.type}</span>
                </li>
              ))}
            </ul>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Close</button>
          {items.length > 0 && <button type="button" className="btn primary" autoFocus
            onClick={async () => { await app.store.retryRejected(); onClose(); app.toast("Trying those items again"); }}>Retry all</button>}
        </div>
      </div>
    </div>
  );
}
