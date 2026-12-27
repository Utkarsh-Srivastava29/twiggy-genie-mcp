import { useState } from "react";
import { api, type Meta, type User } from "../api";
import { ProfileFields, type ProfileDraft } from "./ProfileFields";

export function ProfileModal({ meta, user, onClose, onSaved }: { meta: Meta; user: User; onClose: () => void; onSaved: (u: User) => void }) {
  const p = user.profile;
  const [draft, setDraft] = useState<ProfileDraft>({
    diet: p.diet, allergens: p.allergens, default_budget: p.default_budget, city: p.city,
    locality: meta.cities[p.city]?.find((l) => p.address_line.includes(l)) ?? meta.cities[p.city]?.[0] ?? "", address_line: p.address_line,
  });
  const [error, setError] = useState("");
  const save = async () => {
    try {
      const r = await api<{ user: User }>("/me/profile", { method: "PUT", body: JSON.stringify(draft) });
      onSaved(r.user);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Edit profile" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Your profile</h3>
        <p className="muted small">Genie enforces these in code on every search, cart change and order.</p>
        <ProfileFields meta={meta} value={draft} onChange={setDraft} />
        {error && <div className="error">{error}</div>}
        <div className="row end">
          <button className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>Save</button>
        </div>
      </div>
    </div>
  );
}
