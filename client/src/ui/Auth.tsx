import { useEffect, useState, type FormEvent } from "react";
import { authenticate, getConfig, type Session } from "../api.ts";
import { Icon } from "./icons.tsx";

export function Auth({ onSignedIn }: { onSignedIn: (s: Session) => void }) {
  // No form until the server says whether sign-ups are open, so the form never switches under someone mid-click.
  const [mode, setMode] = useState<"login" | "signup" | null>(null);
  const [canSignUp, setCanSignUp] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getConfig().then(c => {
      if (!c) {
        setMode("login");
        return setError("Can't reach the sync server. Check that it's running.");
      }
      setCanSignUp(c.signup);
      setMode(c.signup ? "signup" : "login");
    });
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await authenticate(mode ?? "login", email, password));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!mode) return <main className="auth" aria-busy="true" />;
  const signup = mode === "signup";
  return (
    <main className="auth">
      <form onSubmit={submit}>
        <div className="mark"><Icon.logo />Horizon</div>
        <h1>{signup ? "Create your account" : "Sign in"}</h1>
        <p>{signup
          ? "Your tasks sync to this server from every device you sign in on."
          : "Sign in to sync your tasks with this server."}</p>
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" type="text" inputMode="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" type="password" autoComplete={signup ? "new-password" : "current-password"} required minLength={8}
            value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn primary" type="submit" disabled={busy}>{busy ? "One moment…" : signup ? "Create account" : "Sign in"}</button>
        {canSignUp && (
          <div className="switchmode">
            {signup ? "Already have an account? " : "New here? "}
            <button type="button" onClick={() => { setMode(signup ? "login" : "signup"); setError(null); }}>
              {signup ? "Sign in" : "Create an account"}
            </button>
          </div>
        )}
      </form>
    </main>
  );
}
