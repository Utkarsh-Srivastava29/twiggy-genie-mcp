import { createEvalUser } from "../src/services/users.js";

export function evalUser(profile: { diet: "veg" | "jain" | "eggetarian" | "nonveg"; allergens?: string[]; city?: string; budget?: number }) {
  return createEvalUser({ allergens: [], city: "Bengaluru", budget: 500, ...profile });
}
