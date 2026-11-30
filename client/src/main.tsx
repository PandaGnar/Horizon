import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
// Fonts ship with the app: no request leaves the user's own server.
import "@fontsource/schibsted-grotesk/400.css";
import "@fontsource/schibsted-grotesk/500.css";
import "@fontsource/schibsted-grotesk/600.css";
import "@fontsource/schibsted-grotesk/700.css";
import "./styles.css";
import { loadSession, saveSession, logout, SESSION_KEY, type Session } from "./api.ts";
import { memoryPersistence, type Persistence } from "./store.ts";
import { idbPersistence } from "./idb.ts";
import { Auth } from "./ui/Auth.tsx";
import { App } from "./ui/App.tsx";

/** IndexedDB when it works; memory otherwise (e.g. some private windows). Data then lives on the server only. */
function devicePersistence(userId: string): Persistence {
  if (typeof indexedDB === "undefined") return memoryPersistence();
  const idb = idbPersistence(`horizon-${userId}`);
  const mem = memoryPersistence();
  let active: Persistence = idb;
  return {
    async load() {
      try { return await idb.load(); } catch { active = mem; return mem.load(); }
    },
    save: (...args) => active.save(...args),
    close: () => active.close?.(),
    clear: () => active.clear?.() ?? Promise.resolve(),
    pending: async () => {
      if (active.pending) return active.pending();
      const s = await active.load();
      return { dirty: s.dirty, rejected: s.rejected ?? [] };
    },
  };
}

function Root() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const persistence = useMemo(() => (session ? devicePersistence(session.user.id) : null), [session?.user.id]);

  const signIn = (s: Session) => { saveSession(s); setSession(s); };

  // Other tabs share the stored session: follow their sign-ins, sign-outs and password changes.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === SESSION_KEY) setSession(loadSession()); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // A 401 for this tab's token only ends the session if no other tab has already replaced it (e.g. after a password change there).
  const authLost = (token: string) => {
    const stored = loadSession();
    if (stored && stored.token !== token) { setSession(stored); return; }
    saveSession(null);
    setSession(null);
  };
  const signOut = () => {
    if (session) logout(session.token);
    saveSession(null);
    setSession(null);
  };

  if (!session || !persistence) return <Auth onSignedIn={signIn} />;
  // Keyed by account, not token: a password change swaps the token without resetting the screen.
  return <App key={session.user.id} session={session} persistence={persistence} onSignOut={signOut}
    onAuthLost={() => authLost(session.token)} onSessionChange={signIn} />;
}

createRoot(document.getElementById("root")!).render(<StrictMode><Root /></StrictMode>);
