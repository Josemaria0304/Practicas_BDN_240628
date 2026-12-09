# Manual_VPS_API_Hibrida · API REST híbrida SQL–NoSQL del E-Commerce

**Unidad 3 · Optativa I: Bases de Datos en la Nube · UTXJ**

La API integra PostgreSQL (`db_test_u2`, 25 tablas) y MongoDB (`db_ecommerce_nosql`, 3 colecciones funcionales y `col_logs`). Ofrece:

- autenticación JWT propia y 7 roles con control de propiedad;
- CRUD sobre todas las tablas y colecciones, y operaciones híbridas;
- simulación masiva de datos;
- auditoría correlacionada por `request_id`;
- documentación en Swagger UI.

El servicio GraphQL de la Unidad 2 se conserva, y ahora usa el mismo JWT.

## URLs

| Recurso | URL |
|---|---|
| Swagger UI | https://srv2060502.hstgr.cloud/docs |
| OpenAPI | https://srv2060502.hstgr.cloud/openapi.json |
| API REST | https://srv2060502.hstgr.cloud/api/v1 |
| Salud | https://srv2060502.hstgr.cloud/health |
| GraphQL | https://srv2060502.hstgr.cloud/graphql (y `http://srv2060502.hstgr.cloud:40635`) |

## Estructura

```text
Manual_VPS_API_Hibrida/
├── Reporte_Unidad3_Equipo.pdf        (se agrega al final)
├── docker-compose.yml                (Unidad 2, sin cambios)
├── docker-compose.u3.yml             api, caddy (HTTPS), cloudflared opcional y ajustes de graphql
├── .env.example  .gitignore  README.md  DESPLIEGUE.md
├── api/                              Dockerfile, package.json (versiones fijas) y src/
│   └── src/
│       ├── server.js app.js config.js
│       ├── lib/      registry (rutas → Express + OpenAPI), auth (JWT/bcrypt), audit, db, tracking, errors
│       └── routes/   auth, users, customer, catalog, orders, nosql, hybrid, simulation, logs
├── sql/                              01 roles y contraseñas · 02 tb_logs · 03 triggers · 04 cuentas técnicas · 05 vistas
├── mongodb/                          01–06 de la Unidad 2 (sin contraseñas) + 07_unidad3_api.js
├── graphql/                          servicio conservado (JWT, roles y auditoría)
├── caddy/Caddyfile                   HTTPS automático
├── scripts/firewall_puertos.sh       restringe pgAdmin, Mongo Express, PostgreSQL y MongoDB a IPs autorizadas
├── docs/                             openapi.json, MR, DDL, diccionarios, matriz de cobertura, arquitectura
└── tests/                            pruebas_remotas.mjs y resultados
```

## Cómo se ejecuta

Los pasos completos están en **[DESPLIEGUE.md](DESPLIEGUE.md)**. En resumen:

```bash
cat .env.example >> .env               # y genera secretos con: openssl rand -hex 32
# migraciones sql/01..05 y mongodb/07 (ver DESPLIEGUE.md §4–5)
docker compose config --quiet && docker compose up -d --build
docker compose ps && docker compose logs --tail=100 api
```

## Identidades de prueba y cómo ingresar

Cada rol tiene una cuenta de prueba. Correo: `<rol>@prueba.utxj` · contraseña: `1234_<rol>`.

| Rol | Correo | Contraseña | id |
|---|---|---|---|
| superadmin | superadmin@prueba.utxj | `1234_superadmin` | 10233 |
| admin | admin@prueba.utxj | `1234_admin` | 10234 |
| seller | seller@prueba.utxj | `1234_seller` | 10235 |
| seller2 | seller2@prueba.utxj | `1234_seller2` | 10236 |
| buyer | buyer@prueba.utxj | `1234_buyer` | 10237 |
| buyer2 | buyer2@prueba.utxj | `1234_buyer2` | 10238 |
| support | support@prueba.utxj | `1234_support` | 10239 |
| common | common@prueba.utxj | `1234_common` | 10240 |
| not_registered | (visitante, sin token) | — | — |

`seller2` y `buyer2` sirven para probar el acceso a recursos ajenos (403/404).

### Cómo ingresar en Swagger

1. Abre https://srv2060502.hstgr.cloud/docs
2. **Auth → POST /auth/login** → *Try it out* y escribe el correo y la contraseña del rol, por ejemplo:
   ```json
   { "email": "admin@prueba.utxj", "password": "1234_admin" }
   ```
3. *Execute* → **200**. Copia el valor de `token` (empieza con `eyJ`, sin comillas).
4. Botón **Authorize** 🔒 (arriba) → pega el token → *Authorize* → *Close*.
5. Ya puedes ejecutar los endpoints con ese rol. **GET /auth/me** muestra con qué cuenta estás.

Para cambiar de rol: **Authorize → Logout**, vuelve a hacer login con otra cuenta y pega el nuevo token.

- El token dura **2 horas**; si aparece **401**, vuelve a hacer login.
- Cada endpoint indica en **Roles** quién puede usarlo y en **Cómo probar** qué valores poner.
- **403** = el rol no tiene permiso · **404** = no existe o es de otro usuario · **409** = duplicado o cambio de estado no permitido · **422** = datos inválidos.
- Para GraphQL usa el mismo token en el encabezado `Authorization: Bearer <token>`.

> Estas cuentas existen solo para pruebas y no tienen datos reales. Al terminar la evaluación se recomienda cambiar sus contraseñas.

## Puntos clave

- **Seguridad:**
  - Contraseñas con bcrypt, migradas desde texto plano con `sql/01`.
  - JWT con `sub`, `role`, `iat`, `exp`, `iss` y `jti`; la cuenta se revisa en cada petición (inactiva o rol cambiado → 401).
  - Recurso de otro usuario → 404; rol sin permiso → 403.
- **Mínimo privilegio:**
  - Cuentas técnicas `api_rest` (PostgreSQL y MongoDB) y `graphql_ro`.
  - Los 7 roles de base de datos y las cuentas de la Unidad 2 se conservan.
- **Consistencia híbrida:**
  - `POST /orders` hace una transacción en PostgreSQL y luego un upsert idempotente del seguimiento en MongoDB.
  - El encabezado `Idempotency-Key` evita duplicados.
  - Si MongoDB está caído responde 202 PENDING, y la reconciliación (automática o `POST /maintenance/reconcile`) lo completa.
- **Auditoría:**
  - `tb_logs` recibe los cambios de 72 triggers (con actor y `request_id`) más las lecturas, denegaciones y errores de la API; es de solo inserción.
  - `col_logs` recibe las solicitudes, los cambios NoSQL y las operaciones de GraphQL.
  - Consultas: `GET /logs`, `/logs/sql`, `/logs/nosql`, `/logs/requests/{id}` y `/logs/statistics`.
- **Simulación:**
  - `POST /simulation/full` funciona por trabajos (202 + `job_id`), con semilla reproducible y lotes.
  - Usa solo correos `@ejemplo.test`, es exclusiva de superadmin y cada fila queda con su `job_id`.

## Pruebas

`node tests/pruebas_remotas.mjs` ejecuta 63 casos contra el VPS y genera `tests/resultados_<fecha>.md` con el `request_id` de cada caso. Antes del despliegue, la API se probó contra el PostgreSQL real con los datos de `db_test_u2`:

- 107 casos REST;
- 16 casos de simulación (1,850 registros con referencias válidas);
- 11 casos de GraphQL.

## Seguridad del repositorio

No se suben `.env`, JWT ni respaldos (ver `.gitignore`); las únicas contraseñas publicadas son las de las cuentas de prueba de esta guía. Los scripts leen las contraseñas de variables de entorno: `TEST_USERS_PASSWORD`, `API_PG_PASSWORD`, `API_MONGO_PASSWORD`, `GRAPHQL_PG_PASSWORD` y `TEAM_PASSWORDS_JSON`.
