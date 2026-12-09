// Exporta la especificación OpenAPI a docs/openapi.json (copia verificable para el repositorio).
// Uso: PG_URL=x MONGO_URL=mongodb://x JWT_SECRET=x PUBLIC_BASE_URL=https://... node src/export-openapi.js ../docs/openapi.json
import { writeFileSync } from "node:fs";
import { openApiDoc, routes } from "./app.js";

const file = process.argv[2] || "openapi.json";
const doc = openApiDoc();
writeFileSync(file, JSON.stringify(doc, null, 2));
console.log(`${file}: ${Object.keys(doc.paths).length} rutas, ${routes.length} operaciones`);
process.exit(0);
