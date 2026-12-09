# Arquitectura y decisiones técnicas · API híbrida E-Commerce (Unidad 3)

## 1. Arquitectura

```mermaid
flowchart LR
  subgraph Clientes
    SW[Swagger UI / Postman / navegador]
    GQ[Cliente GraphQL]
  end
  subgraph VPS["VPS srv2060502 · Docker Compose nosql_240628 · red nosql_240628_net"]
    CADDY["Caddy :443 HTTPS<br>Let's Encrypt"]
    API["u3_api_240628<br>Node 22 + Express<br>JWT · RBAC · Zod · auditoría"]
    GQL["u2_graphql_240628<br>Apollo · mismo JWT"]
    PG[("pg_240628<br>PostgreSQL 18<br>db_test_u2 · 25 tablas<br>tb_logs + 72 triggers")]
    MG[("u2_mongo_240628<br>MongoDB 8 --auth<br>3 colecciones + col_logs")]
    PGA["pgAdmin :40632<br>restringido por firewall"]
    ME["Mongo Express :40634<br>restringido por firewall"]
    SPOOL[["volumen u3_api_240628_data<br>spool de auditoría"]]
  end
  SW -- "HTTPS /docs /api/v1" --> CADDY
  GQ -- "HTTPS /graphql" --> CADDY
  CADDY --> API
  CADDY --> GQL
  API -- "api_rest (mínimo privilegio)<br>SET LOCAL app.request_id/actor" --> PG
  API -- "api_rest (rol api_service)" --> MG
  API -. "si una bitácora no responde" .-> SPOOL
  GQL -- "graphql_app" --> MG
  GQL -- "graphql_ro (solo SELECT)" --> PG
  PGA --> PG
  ME --> MG
```

| Servicio | Contenedor | Puerto host | Exposición |
|---|---|---|---|
| API REST + Swagger | u3_api_240628 | 127.0.0.1:40636 | Pública solo por Caddy (HTTPS 443) |
| Caddy (HTTPS) | u3_caddy_240628 | 80, 443 | Pública |
| GraphQL | u2_graphql_240628 | 40635 | Pública (y por HTTPS en /graphql) |
| PostgreSQL | pg_240628 | 40631 | Solo IPs autorizadas (DOCKER-USER) |
| pgAdmin | pgadmin_240628 | 40632 | Solo IPs autorizadas |
| MongoDB | u2_mongo_240628 | 40633 | Solo IPs autorizadas |
| Mongo Express | u2_mongoexpress_240628 | 40634 | Solo IPs autorizadas |

## 2. Tecnologías y por qué

| Componente | Elección | Justificación |
|---|---|---|
| API | Node.js 22 + Express 4 | Mismo lenguaje que GraphQL (Unidad 2); un solo stack para el equipo |
| SQL | `pg` con consultas parametrizadas | La guía acepta consultas parametrizadas u ORM; con SQL explícito se ven los triggers, vistas y transacciones. Las columnas modificables pasan por listas blancas (sin asignación masiva) |
| NoSQL | Driver oficial `mongodb` | Control directo de upserts, índices y validadores JSON Schema |
| Validación | Zod 4 | Un esquema por endpoint valida tipos, rangos y rechaza campos no permitidos (422), y genera el JSON Schema de OpenAPI |
| Seguridad | JWT HS256 propio + bcrypt (costo 10) | Sin proveedor externo; contraseñas migradas a bcrypt con pgcrypto |
| Documentación | OpenAPI 3.1 + Swagger UI | Generada del mismo registro de rutas que ejecuta la API (no se desincroniza) |
| HTTPS | Caddy 2 | Certificado automático; alternativa: túnel de Cloudflare (perfil `tunnel`) |

## 3. Identidad y autorización

- **Login:** `POST /api/v1/auth/login` compara la contraseña con el hash bcrypt de `tb_users.password` y emite un JWT con `sub`, `role`, `iat`, `exp`, `iss` y `jti`.
- **En cada petición** se verifica firma, expiración y emisor, y se vuelve a leer el usuario: si está inactivo o su rol cambió, el token deja de servir (401).
- **Actor y rol** salen siempre del token, nunca del cuerpo. El registro público fuerza `buyer`; un campo `role` en el cuerpo se rechaza con 422.
- **Propiedad:** recursos de otro usuario final → **404** (no se revela que existen). Operación no permitida para el rol → **403**. Producto de otro vendedor → 403 (el catálogo es público).

### Mapeo de roles de negocio a persistencia

| Rol de negocio (JWT) | Cómo llega a PostgreSQL | Cómo llega a MongoDB |
|---|---|---|
| Los 7 roles | Cuenta técnica `api_rest`: SELECT/INSERT/UPDATE en tablas de negocio, DELETE solo en 3 tablas puente, tb_logs solo SELECT/INSERT. El rol de negocio viaja en `app.actor_role` para los triggers | Cuenta técnica `api_rest` con rol `api_service`: CRUD en 3 colecciones, col_logs solo find/insert |
| GraphQL | `graphql_ro`: SELECT en 5 tablas | `graphql_app` (Unidad 2) + reglas por rol en cada resolver |
| Acceso directo (pgAdmin, mongosh) | Los 7 roles NOLOGIN y las cuentas del equipo de la Unidad 2 se conservan sin cambios | Los 7 roles personalizados y las cuentas `u_<rol>` de la Unidad 2 se conservan |

La matriz completa por endpoint está en `catalogo_endpoints.md` y en Swagger (cada operación indica sus roles).

## 4. Consistencia entre motores

PostgreSQL es la fuente de identidad y de los datos transaccionales; MongoDB conserva los documentos de la Unidad 2. No existe una transacción que abarque los dos motores, así que:

1. **Validar antes de escribir:** todo documento con `user_id`, `product_id` u `order_id` se valida contra PostgreSQL antes de insertarse (no hay documentos huérfanos; `GET /maintenance/consistency` lo comprueba).
2. **Escritura híbrida (`POST /orders`):**
   - Transacción local de PostgreSQL: pedido, partidas y descuento de stock (`FOR UPDATE`).
   - COMMIT.
   - Upsert idempotente del seguimiento en MongoDB, con número de guía determinista (`UTX<pedido>P1`) e índice único.
3. **Idempotencia:** el encabezado `Idempotency-Key` se guarda en `tbb_orders.key` (único). Un reintento devuelve el mismo pedido (200) y no duplica nada.
4. **Fallo de MongoDB después del COMMIT:**
   - Respuesta **202** con `tracking.status = PENDING` y un evento PENDING en tb_logs.
   - La reconciliación automática (cada 30 s) o `POST /maintenance/reconcile` crea el seguimiento faltante. Es idempotente.
5. **Fallo de PostgreSQL:** 503, sin escritura en MongoDB.
6. **Lecturas híbridas** (`/profile`, `/detail`): si un motor falla se devuelve lo disponible con `sections.<parte> = PARTIAL` y `warning`. Nunca se presenta como completo.
7. **Bitácora duradera:** si tb_logs o col_logs no responden, el evento se guarda en el spool (volumen `u3_api_240628_data`) y se reconcilia después. Los fallos nunca se pierden, aunque la transacción se revierta: el evento de error se escribe fuera de ella.

## 5. Auditoría correlacionada

| Evento | Dónde | Quién lo genera |
|---|---|---|
| Solicitud HTTP (`event_type=request`) | col_logs, `engine=api` | Registro de rutas, al final de cada petición (incluye 401/403/422) |
| Cambio de datos SQL (`data`) | tb_logs, `source=trigger` | 72 triggers con actor, rol, IP, request_id y before/after redactados |
| Lectura SQL, denegación, error (`access`) | tb_logs, `source=api` | API (los triggers no ven las lecturas) |
| Cambio o lectura NoSQL | col_logs, `engine=mongodb` | Capa de servicios, con before/after |
| GraphQL | col_logs, `engine=graphql` | Cada resolver |
| Simulación | tb_logs (por fila, `job_id`) y col_logs (por lote, `job_id`) | Triggers y generador |

- **Formato común:** `GET /api/v1/logs` une las dos bitácoras.
- **Reconstrucción de una solicitud:** `GET /api/v1/logs/requests/{requestId}` devuelve todos sus eventos de ambos motores, en orden.
- **Inmutabilidad:** tb_logs es de solo inserción (trigger que bloquea UPDATE, DELETE y TRUNCATE, incluso para administradores); col_logs no tiene update ni remove para `api_rest`.
- **Datos sensibles:** `password`, `provider_method_ref`, `gateway_response` y los tokens nunca se copian.
