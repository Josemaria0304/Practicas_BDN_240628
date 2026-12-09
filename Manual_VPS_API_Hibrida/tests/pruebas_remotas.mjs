// Pruebas remotas contra la API desplegada (desde tu PC, Node 22, sin instalar nada).
//   PowerShell:  $env:BASE="https://srv2060502.hstgr.cloud"; $env:TEST_USERS_PASSWORD="..."; node tests/pruebas_remotas.mjs
//   bash:        BASE=https://srv2060502.hstgr.cloud TEST_USERS_PASSWORD=... node tests/pruebas_remotas.mjs
// Genera tests/resultados_<fecha>.md con: ID, hora, actor/rol, método y URL, código esperado/obtenido, request_id y veredicto.
// El JWT nunca se imprime.
import { writeFileSync } from "node:fs";

const BASE = (process.env.BASE || "https://srv2060502.hstgr.cloud").replace(/\/$/, "");
const PW = process.env.TEST_USERS_PASSWORD;
if (!PW) { console.error("Define TEST_USERS_PASSWORD"); process.exit(1); }
const A = "/api/v1";
const results = [];
let pass = 0, fail = 0;

async function call(method, path, { token, body, raw, headers = {} } = {}) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j, rid: r.headers.get("x-request-id"), method, path };
}
function check(id, actor, r, expected, extraOk = true, note = "") {
  const okk = (Array.isArray(expected) ? expected.includes(r.s) : r.s === expected) && extraOk;
  okk ? pass++ : fail++;
  results.push({ id, time: new Date().toISOString(), actor, req: `${r.method} ${r.path}`, expected: [].concat(expected).join("/"), got: r.s, rid: r.rid || "", ok: okk, note });
  console.log(`${okk ? "OK  " : "FAIL"} ${id.padEnd(7)} ${actor.padEnd(14)} ${r.method.padEnd(6)} ${r.path.slice(0, 60).padEnd(60)} ${String(r.s)} ${note}`.slice(0, 220));
  return r;
}
const T = {}, ID = {};
const login = async (role, suffix = "") => {
  const r = await call("POST", `${A}/auth/login`, { body: { email: `${role}${suffix}@prueba.utxj`, password: `${PW}_${role}${suffix}` } });
  T[role + suffix] = r.j.token; ID[role + suffix] = r.j.user?.id; return r;
};

// ---------- Identidad ----------
check("VPS-03", "anónimo", await call("GET", "/health"), 200);
for (const r of ["superadmin", "admin", "seller", "buyer", "support", "common"]) check("AU-01", r, await login(r), 200, true, "rol=" + (T[r] ? r : "?"));
await login("buyer", "2"); await login("seller", "2");
check("AU-02", "anónimo", await call("POST", `${A}/auth/login`, { body: { email: "buyer@prueba.utxj", password: "incorrecta1" } }), 401);
check("AU-03", "sin JWT", await call("GET", `${A}/users`), 401);
check("AU-03", "JWT alterado", await call("GET", `${A}/users`, { token: T.admin.slice(0, -4) + "AAAA" }), 401);
let r = check("AU-04", "not_registered", await call("GET", `${A}/products?limit=5&sort=current_price&order=desc`), 200);
check("AU-05", "common", await call("PATCH", `${A}/users/${ID.common}/role`, { token: T.common, body: { role: "admin" } }), 403);
check("AU-05", "buyer", await call("PATCH", `${A}/users/${ID.buyer}`, { token: T.buyer, body: { role: "superadmin" } }), 422, true, "role no permitido en el cuerpo");
const s2 = await call("GET", `${A}/products?owner_id=${ID.seller2}&limit=1`);
const foreign = s2.j.data?.[0]?.id;
check("AU-06", "seller", await call("PATCH", `${A}/products/${foreign}`, { token: T.seller, body: { current_price: 1 } }), 403, true, `producto ${foreign} de seller2`);
check("AU-07", "support", await call("GET", `${A}/users?limit=3`, { token: T.support }), 200);
check("AU-07", "support", await call("DELETE", `${A}/users/${ID.common}`, { token: T.support }), 403);
check("AU-08", "admin", await call("POST", `${A}/users`, { token: T.admin, body: { email: `x${Date.now()}@correo.test`, nickname: `x${Date.now()}`, password: "Admin2026x", role: "superadmin", given_names: "Ana", family_names: "Ruiz" } }), 403, true, "sin escalamiento");
check("AU-08", "admin", await call("PATCH", `${A}/users/${ID.superadmin}/role`, { token: T.admin, body: { role: "buyer" } }), 403);

// ---------- SQL ----------
const stamp = Date.now();
r = check("SQL-01", "admin", await call("POST", `${A}/users`, { token: T.admin, body: { email: `sql01.${stamp}@correo.test`, nickname: `sql01_${stamp}`, password: `Tmp${stamp}a`, role: "buyer", given_names: "Luis", family_names: "Pérez" } }), 201);
const newU = r.j.id;
check("SQL-02", "admin", await call("POST", `${A}/users`, { token: T.admin, body: { email: `sql01.${stamp}@correo.test`, nickname: `otro_${stamp}`, password: `Tmp${stamp}a`, role: "buyer", given_names: "Luis", family_names: "Pérez" } }), 409);
check("SQL-03", "admin", await call("GET", `${A}/users?role=seller&sort=email&order=desc&limit=5`, { token: T.admin }), 200);
check("SQL-04", "common", await call("PATCH", `${A}/users/${ID.common}`, { token: T.common, body: { phone: "7641112233" } }), 200);
check("SQL-05", "admin", await call("DELETE", `${A}/users/${newU}`, { token: T.admin }), 200);
r = check("SQL-06", "seller", await call("POST", `${A}/products`, { token: T.seller, body: { sku: `UTXJ-${stamp}`, name: "Termo de acero 750 ml", current_price: 349.9, current_stock: 40, category_ids: [38] } }), 201);
const myP = r.j.id;
check("SQL-07", "not_registered", await call("GET", `${A}/products?q=termo&min_price=100&max_price=500&sort=current_price&page=1&limit=10`), 200);
check("SQL-08", "seller", await call("PATCH", `${A}/products/${myP}`, { token: T.seller, body: { current_price: 329.9, current_stock: 55 } }), 200);
check("SQL-09", "seller", await call("POST", `${A}/products`, { token: T.seller, body: { sku: `BAD-${stamp}`, name: "Malo", current_price: -5, current_stock: 1, category_ids: [38] } }), 422);
check("SQL-09", "seller", await call("POST", `${A}/products`, { token: T.seller, body: { sku: `BAD2-${stamp}`, name: "Malo", current_price: 5, current_stock: 1, category_ids: [99999999] } }), 422, true, "categoría inexistente");

// ---------- Integración híbrida ----------
const IK = `idem-${stamp}`;
r = check("INT-03", "buyer", await call("POST", `${A}/orders`, { token: T.buyer, body: { items: [{ product_id: myP, quantity: 2 }] }, headers: { "idempotency-key": IK } }), [201, 202]);
const order = r.j.order?.id, ridOrder = r.j.request_id;
check("INT-03", "buyer", await call("POST", `${A}/orders`, { token: T.buyer, body: { items: [{ product_id: myP, quantity: 2 }] }, headers: { "idempotency-key": IK } }), 200, true, "reintento idempotente");
r = await call("POST", `${A}/orders/${order}/payments`, { token: T.buyer, body: { payment_method_id: 1 } }); check("PAY", "buyer", r, 201);
const pay = r.j.payment?.payment_id;
check("ORD", "seller", await call("PATCH", `${A}/orders/${order}/status`, { token: T.seller, body: { status: "Attended" } }), 200);
check("ORD", "support", await call("PATCH", `${A}/orders/${order}/status`, { token: T.support, body: { status: "Sended", location: "Puebla, Pue." } }), 200);
check("ORD", "support", await call("PATCH", `${A}/orders/${order}/status`, { token: T.support, body: { status: "Delivered", location: "Xicotepec" } }), 200);
check("INT-01", "buyer", await call("GET", `${A}/users/${ID.buyer}/profile`, { token: T.buyer }), 200);
check("INT-02", "not_registered", await call("GET", `${A}/products/${myP}/detail`), 200);
r = check("INT-04", "admin", await call("POST", `${A}/users/999999999/addresses`, { token: T.admin, body: { alias: "Casa", street: "Calle", ext_number: "1", neighborhood: "Centro", city: "Puebla", state: "Puebla", zip_code: "72000" } }), 404, true, "sin documento huérfano");

// ---------- NoSQL ----------
r = check("NS-01", "buyer", await call("POST", `${A}/users/${ID.buyer}/addresses`, { token: T.buyer, body: { alias: "Casa", street: "Av. Juárez", ext_number: "120", neighborhood: "Centro", city: "Xicotepec de Juárez", state: "Puebla", zip_code: "73080", phone: "7641234567", is_default: true } }), 201);
const ad = r.j.id;
check("NS-02", "buyer", await call("GET", `${A}/users/${ID.buyer}/addresses`, { token: T.buyer }), 200);
check("NS-02", "buyer2", await call("GET", `${A}/users/${ID.buyer}/addresses`, { token: T.buyer2 }), 404, true, "ajeno");
check("NS-03", "buyer", await call("PATCH", `${A}/users/${ID.buyer}/addresses/${ad}`, { token: T.buyer, body: { references: "Portón negro" } }), 200);
check("NS-04", "buyer", await call("DELETE", `${A}/users/${ID.buyer}/addresses/${ad}`, { token: T.buyer }), 204);
r = check("NS-05", "buyer", await call("POST", `${A}/products/${myP}/reviews`, { token: T.buyer, body: { rating: 5, title: "Excelente", comment: "Mantiene el frío todo el día" } }), 201, true, "verified_purchase");
const rv = r.j.id;
check("NS-06", "not_registered", await call("GET", `${A}/products/${myP}/reviews?minRating=4&sort=rating`), 200);
check("NS-07", "buyer2", await call("PATCH", `${A}/products/${myP}/reviews/${rv}`, { token: T.buyer2, body: { rating: 1 } }), 403, true, "reseña ajena");
check("NS-07", "buyer", await call("PATCH", `${A}/products/${myP}/reviews/${rv}`, { token: T.buyer, body: { rating: 4 } }), 200);
r = check("NS-09", "support", await call("POST", `${A}/orders/${order}/tracking`, { token: T.support, body: { carrier: "DHL", tracking_number: `DHL${String(stamp).slice(-10)}`, estimated_delivery: new Date(Date.now() + 2 * 864e5).toISOString(), location: "CDMX", products: [myP] } }), 201);
const tk = r.j.id;
check("NS-10", "buyer", await call("GET", `${A}/orders/${order}/tracking`, { token: T.buyer }), 200);
check("NS-11", "support", await call("PATCH", `${A}/orders/${order}/tracking/${tk}`, { token: T.support, body: { status: "en_transito", location: "Puebla" } }), 200);
check("NS-12", "support", await call("DELETE", `${A}/orders/${order}/tracking/${tk}?reason=Intento%20sin%20autorizacion`, { token: T.support }), 403, true, "historial protegido");
check("NS-08", "buyer", await call("DELETE", `${A}/products/${myP}/reviews/${rv}`, { token: T.buyer }), 204);

// ---------- Validación ----------
check("VAL-01", "anónimo", await call("POST", `${A}/auth/login`, { raw: "{malo" }), 400);
check("VAL-01", "anónimo", await call("POST", `${A}/auth/register`, { body: { email: "x@correo.test", nickname: "xx_t", password: "Clave2026", given_names: "Ana", family_names: "Ruiz", role: "admin" } }), 422, true, "campo no permitido");
check("VAL-02", "anónimo", await call("GET", `${A}/products/999999999`), 404);
check("VAL-02", "anónimo", await call("GET", `${A}/products?page=0`), 422);

// ---------- Simulación ----------
check("SIM-05", "buyer", await call("POST", `${A}/simulation/full`, { token: T.buyer, body: { users: 10 } }), 403);
check("SIM-05", "superadmin", await call("POST", `${A}/simulation/full`, { token: T.superadmin, body: { users: 99999999 } }), 422);

// ---------- Bitácoras ----------
await new Promise((res) => setTimeout(res, 800));
r = check("LOG-05", "superadmin", await call("GET", `${A}/logs/requests/${ridOrder}`, { token: T.superadmin }), 200);
console.log("        motores correlacionados:", r.j.engines, "eventos:", r.j.events);
const from = new Date(Date.now() - 3600e3).toISOString(), to = new Date(Date.now() + 60e3).toISOString();
check("LOG-01", "superadmin", await call("GET", `${A}/logs/sql?actor_id=${ID.seller}&from=${from}&to=${to}`, { token: T.superadmin }), 200);
check("LOG-02", "admin", await call("GET", `${A}/logs/nosql?role=buyer&operation=UPDATE`, { token: T.admin }), 200);
check("LOG-04", "admin", await call("GET", `${A}/logs?outcome=DENIED&operation=AUTH&from=${from}&to=${to}`, { token: T.admin }), 200);
check("LOG-06", "buyer", await call("GET", `${A}/logs`, { token: T.buyer }), 403);
check("LOG", "superadmin", await call("GET", `${A}/logs/statistics`, { token: T.superadmin }), 200);

// ---------- Reporte ----------
const md = [`# Resultados de pruebas remotas`, ``, `- Base: ${BASE}`, `- Fecha: ${new Date().toISOString()}`, `- Total: ${pass} correctas, ${fail} fallidas`, ``,
  `| ID | Hora (UTC) | Actor/rol | Solicitud | Esperado | Obtenido | request_id | Veredicto | Nota |`, `|---|---|---|---|---|---|---|---|---|`,
  ...results.map((x) => `| ${x.id} | ${x.time.slice(11, 19)} | ${x.actor} | \`${x.req}\` | ${x.expected} | ${x.got} | \`${x.rid}\` | ${x.ok ? "✅" : "❌"} | ${x.note} |`)].join("\n");
const file = `tests/resultados_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.md`;
writeFileSync(file, md + "\n");
console.log(`\n${pass} correctas, ${fail} fallidas · ${file}`);
process.exit(fail ? 1 : 0);
