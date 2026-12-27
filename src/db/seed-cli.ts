import { openDatabase } from "./index.js";
import { seedCatalog } from "./seed.js";

const db = openDatabase();
const res = seedCatalog(db);
console.log(`Seeded ${res.restaurants} restaurants and ${res.dishes} dishes (${res.flagged} descriptions sanitised).`);
db.close();
