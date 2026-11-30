import { useEffect, useRef, useState, type FormEvent } from "react";
import { changePassword, type Session } from "../api.ts";

export function PasswordDialog({ token, onClose, onChanged }: { token: string; onClose: () => void; onChanged: (s: Session) => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus(); }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next.length < 8) return setError("New passwords need at least 8 characters.");
    setBusy(true);
    setError(null);
    try { onChanged(await changePassword(token, current, next)); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  return (
    <div className="palette-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <form className="palette dialog" role="dialog" aria-modal="true" aria-labelledby="pw-title" onSubmit={submit}>
        <h2 id="pw-title">Change password</h2>
        <p>Every other device is signed out. This one stays signed in.</p>
        <div className="field">
          <label htmlFor="pw-current">Current password</label>
          <input ref={first} id="pw-current" type="password" autoComplete="current-password" required value={current} onChange={e => setCurrent(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="pw-next">New password</label>
          <input id="pw-next" type="password" autoComplete="new-password" required minLength={8} value={next} onChange={e => setNext(e.target.value)} />
        </div>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? "Changing…" : "Change password"}</button>
        </div>
      </form>
    </div>
  );
}
