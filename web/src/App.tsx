import { useEffect, useState } from "react";
import { api, tokenStore, type Meta, type User } from "./api";
import { AuthScreen } from "./components/AuthScreen";
import { GenieScreen } from "./components/GenieScreen";

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api<Meta>("/meta").then(setMeta).catch(() => undefined);
    if (!tokenStore.get()) return setLoading(false);
    api<{ user: User }>("/me")
      .then((r) => setUser(r.user))
      .catch(() => tokenStore.clear())
      .finally(() => setLoading(false));
  }, []);

  const logout = async () => {
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    tokenStore.clear();
    localStorage.removeItem("twiggy_conversation");
    setUser(null);
  };

  if (loading || !meta) return <div className="splash">🧞 Loading Genie…</div>;
  if (!user) return <AuthScreen meta={meta} onAuthed={(u, t) => { tokenStore.set(t); setUser(u); }} />;
  return <GenieScreen user={user} meta={meta} onUser={setUser} onLogout={logout} />;
}
