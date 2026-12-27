import { useState, type FormEvent } from "react";
import { api, type Meta, type User } from "../api";
import { ProfileFields, type ProfileDraft } from "./ProfileFields";

const DEMOS = [
  { email: "asha@twiggy.test", label: "Asha · veg, peanut allergy · Bengaluru" },
  { email: "rohan@twiggy.test", label: "Rohan · non-veg, shellfish allergy · Chennai" },
  { email: "meera@twiggy.test", label: "Meera · Jain, gluten-free · Mumbai" },
  { email: "kabir@twiggy.test", label: "Kabir · eggetarian · Delhi" },
];

export function AuthScreen({ meta, onAuthed }: { meta: Meta; onAuthed: (u: User, token: string) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const firstCity = Object.keys(meta.cities)[0];
  const [profile, setProfile] = useState<ProfileDraft>({
    diet: "veg", allergens: [], default_budget: 500, city: firstCity, locality: meta.cities[firstCity][0], address_line: "",
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e?: FormEvent, override?: { email: string; password: string }) => {
    e?.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r =
        mode === "login" || override
          ? await api<{ user: User; token: string }>("/auth/login", { method: "POST", body: JSON.stringify(override ?? { email, password }) })
          : await api<{ user: User; token: string }>("/auth/signup", {
              method: "POST",
              body: JSON.stringify({ email, password, name, profile: { ...profile, address_line: profile.address_line || undefined } }),
            });
      onAuthed(r.user, r.token);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <div className="auth-card">
        <h1><span aria-hidden>🧞</span> Twiggy Genie</h1>
        <p className="muted">Order food by just saying what you want. Genie respects your diet and allergies and never orders without your yes.</p>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={mode === "login"} className={mode === "login" ? "active" : ""} onClick={() => setMode("login")}>Log in</button>
          <button role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>Sign up</button>
        </div>
        <form onSubmit={submit}>
          {mode === "signup" && (
            <label>Name<input required value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" /></label>
          )}
          <label>Email<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" /></label>
          <label>
            Password
            <input required type="password" minLength={mode === "signup" ? 8 : 1} value={password} onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "signup" ? "new-password" : "current-password"} />
          </label>
          {mode === "signup" && <ProfileFields meta={meta} value={profile} onChange={setProfile} />}
          {error && <div className="error" role="alert">{error}</div>}
          <button className="primary" disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}</button>
        </form>
        <div className="demo">
          <div className="muted small">Or try a demo account (password <code>twiggy123</code>):</div>
          {DEMOS.map((d) => (
            <button key={d.email} className="link" disabled={busy} onClick={() => submit(undefined, { email: d.email, password: "twiggy123" })}>{d.label}</button>
          ))}
        </div>
      </div>
    </div>
  );
}
