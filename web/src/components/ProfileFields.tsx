import type { Meta } from "../api";

export interface ProfileDraft {
  diet: string;
  allergens: string[];
  default_budget: number;
  city: string;
  locality: string;
  address_line: string;
}

const DIET_LABELS: Record<string, string> = { veg: "Vegetarian", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-veg" };

export function ProfileFields({ meta, value, onChange }: { meta: Meta; value: ProfileDraft; onChange: (v: ProfileDraft) => void }) {
  const set = (patch: Partial<ProfileDraft>) => onChange({ ...value, ...patch });
  const localities = meta.cities[value.city] ?? [];
  return (
    <div className="profile-fields">
      <div className="row">
        <label>
          City
          <select value={value.city} onChange={(e) => set({ city: e.target.value, locality: meta.cities[e.target.value][0] })}>
            {Object.keys(meta.cities).map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>
          Area
          <select value={value.locality} onChange={(e) => set({ locality: e.target.value })}>
            {localities.map((l) => <option key={l}>{l}</option>)}
          </select>
        </label>
      </div>
      <label>
        Address
        <input value={value.address_line} placeholder="Flat, street, landmark" onChange={(e) => set({ address_line: e.target.value })} />
      </label>
      <div className="row">
        <label>
          Diet
          <select value={value.diet} onChange={(e) => set({ diet: e.target.value })}>
            {meta.diets.map((d) => <option key={d} value={d}>{DIET_LABELS[d] ?? d}</option>)}
          </select>
        </label>
        <label>
          Default budget (₹)
          <input type="number" min={50} step={50} value={value.default_budget} onChange={(e) => set({ default_budget: Number(e.target.value) })} />
        </label>
      </div>
      <fieldset>
        <legend>Allergies</legend>
        <div className="chips">
          {meta.allergens.map((a) => {
            const on = value.allergens.includes(a);
            return (
              <button type="button" key={a} className={`chip ${on ? "on" : ""}`} aria-pressed={on}
                onClick={() => set({ allergens: on ? value.allergens.filter((x) => x !== a) : [...value.allergens, a] })}>
                {a.replace("_", " ")}
              </button>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
