-- 05_vistas.sql · Unidad 3
-- Conserva y adapta a PostgreSQL las vistas SQL de la Unidad 1 (MySQL) y agrega las que usa la API.
--   - 24 vistas vw_trazabilidad_* (una por tabla, mismo nombre y columnas que en MySQL, más los
--     campos nuevos de correlación: request_id, actor_id, actor_role, outcome, source)
--   - vw_total_products_by_category (recursiva, igual que en MySQL)
--   - vw_api_catalog, vw_api_order_summary y vw_logs_sql_api (usadas por la API)
-- Las vistas de los casos de prueba 1–5 de MySQL dependían de IDs y fechas de esas pruebas; siguen en MySQL.
--
-- Ejecutar:
--   docker exec -i pg_240628 psql -U "$PG_ADMIN_USER" -d db_test_u2 -v ON_ERROR_STOP=1 < sql/05_vistas.sql

\set ON_ERROR_STOP on

-- ---------------------------------------------------------------
-- 1. Trazabilidad por tabla
--    En MySQL "roles" salía de mysql.role_edges; aquí: rol de negocio si vino de la API,
--    o los roles de PostgreSQL del usuario técnico si fue un cambio directo.
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_pg_roles_of(u text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_agg(r.rolname, ', ' ORDER BY r.rolname), 'Sin rol asignado')
    FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.roleid
    JOIN pg_roles u2 ON u2.oid = m.member
   WHERE u2.rolname = split_part(u, '@', 1)
$$;

DO $$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('vw_trazabilidad_cancelaciones', 'tb_cancellations'),
    ('vw_trazabilidad_carrito_compras', 'tbd_carts_items'),
    ('vw_trazabilidad_carritos', 'tb_carts'),
    ('vw_trazabilidad_categorias', 'tbc_categories'),
    ('vw_trazabilidad_componentes_direccion', 'tbd_address_components'),
    ('vw_trazabilidad_detalle_ordenes', 'tbd_order_details'),
    ('vw_trazabilidad_devoluciones', 'tb_returns'),
    ('vw_trazabilidad_direcciones_usuario', 'tb_user_addresses'),
    ('vw_trazabilidad_envios', 'tb_shipments'),
    ('vw_trazabilidad_items_orden_vendedor', 'tbd_order_items'),
    ('vw_trazabilidad_lista_deseos', 'tbd_users_wishlist_proudcts'),
    ('vw_trazabilidad_metodos_pago', 'tbc_payment_methods'),
    ('vw_trazabilidad_metodos_pago_usuario', 'tbd_user_payment_methods'),
    ('vw_trazabilidad_ordenes', 'tbb_orders'),
    ('vw_trazabilidad_ordenes_vendedor', 'tb_seller_orders'),
    ('vw_trazabilidad_pagos', 'tbd_payments'),
    ('vw_trazabilidad_personas', 'tb_people'),
    ('vw_trazabilidad_productos', 'tb_products'),
    ('vw_trazabilidad_productos_categorias', 'tbd_products_categories'),
    ('vw_trazabilidad_reembolsos', 'tb_refunds'),
    ('vw_trazabilidad_tipos_metodos_pago', 'tbc_payment_methods_types'),
    ('vw_trazabilidad_transacciones_pago', 'tb_payment_transactions'),
    ('vw_trazabilidad_users_offer_products', 'tbd_users_offer_products'),
    ('vw_trazabilidad_usuarios', 'tb_users')) AS x(vista, tabla)
  LOOP
    EXECUTE format($v$
      CREATE OR REPLACE VIEW %I AS
      SELECT b.id AS log_id, b.table_name, b.operation AS operacion, b.db_user AS usuario_bd,
             coalesce(b.actor_role, fn_pg_roles_of(b.db_user)) AS roles,
             b.description AS detalle, b.operation_date, b.operation_status AS estado_operacion,
             b.request_id, b.actor_id, b.actor_role, b.outcome, b.source
        FROM tb_logs b
       WHERE b.table_name = %L$v$, v.vista, v.tabla);
  END LOOP;
END $$;

-- ---------------------------------------------------------------
-- 2. Productos por categoría (recursiva, convertida de MySQL)
-- ---------------------------------------------------------------
CREATE OR REPLACE VIEW vw_total_products_by_category AS
WITH RECURSIVE categoryhierarchy AS (
  SELECT c.id AS category_id, c.name::varchar(500) AS category_path, 1 AS category_level
    FROM tbc_categories c WHERE c.sup_id_category IS NULL
  UNION ALL
  SELECT c.id, (h.category_path || ' -> ' || c.name)::varchar(500), h.category_level + 1
    FROM tbc_categories c JOIN categoryhierarchy h ON c.sup_id_category = h.category_id
)
SELECT ch.category_id, ch.category_path, ch.category_level,
       count(pc.product_id) AS total_products,
       count(*) FILTER (WHERE pc.status) AS total_active_products,
       count(*) FILTER (WHERE pc.status IS FALSE) AS total_inactive_products,
       0::bigint AS total_uncategorized_products
  FROM categoryhierarchy ch
  LEFT JOIN tbd_products_categories pc ON pc.category_id = ch.category_id
 GROUP BY ch.category_id, ch.category_path, ch.category_level
UNION ALL
SELECT NULL, 'Sin categoría', 0, count(p.id),
       count(*) FILTER (WHERE p.status), count(*) FILTER (WHERE p.status IS FALSE), count(p.id)
  FROM tb_products p
 WHERE NOT EXISTS (SELECT 1 FROM tbd_products_categories pc WHERE pc.product_id = p.id);

-- ---------------------------------------------------------------
-- 3. Vistas de la API
-- ---------------------------------------------------------------
-- Catálogo público: solo campos públicos (sin costos internos ni datos del vendedor)
CREATE OR REPLACE VIEW vw_api_catalog AS
SELECT p.id, p.sku, p.name, p.description, p.current_price, p.current_stock, p.status,
       p.creation_date, p.last_update,
       coalesce((SELECT array_agg(pc.category_id ORDER BY pc.category_id)
                   FROM tbd_products_categories pc WHERE pc.product_id = p.id AND pc.status), '{}') AS category_ids,
       (SELECT o.user_id FROM tbd_users_offer_products o
         WHERE o.product_id = p.id AND o.type_ownership = 'Owner' ORDER BY o.product_offer_id LIMIT 1) AS owner_id
  FROM tb_products p;

-- Resumen de pedido: totales calculados contra el detalle (para verificar congruencia de importes)
CREATE OR REPLACE VIEW vw_api_order_summary AS
SELECT o.id, o.key, o.user_id, o.status_string, o.status, o.total_products, o.total_cost,
       coalesce(d.items, 0) AS detail_items, coalesce(d.units, 0) AS detail_units,
       coalesce(d.amount, 0) AS detail_amount,
       (round(o.total_cost, 2) = round(coalesce(d.amount, 0), 2)) AS amounts_match,
       o.creation_date, o.last_update
  FROM tbb_orders o
  LEFT JOIN (SELECT order_id, count(*) AS items, sum(quantity) AS units, sum(subtotal) AS amount
               FROM tbd_order_details GROUP BY order_id) d ON d.order_id = o.id;

-- Bitácora SQL en el formato común de la API
CREATE OR REPLACE VIEW vw_logs_sql_api AS
SELECT l.event_id::text AS event_id, l.request_id, l.job_id, l.event_type,
       l.actor_id, coalesce(l.actor_role, CASE WHEN l.source IN ('database', 'legacy') THEN 'db:' || l.db_user END) AS actor_role,
       l.db_user, l.operation_date AS occurred_at, l.ip, l.engine, l.table_name AS resource, l.record_id,
       upper(l.operation) AS operation, l.method, l.endpoint, l.before_data AS before, l.after_data AS after,
       l.outcome, l.http_status, l.description, l.source, l.duration_ms, l.id AS seq
  FROM tb_logs l;

GRANT SELECT ON ALL TABLES IN SCHEMA public TO superadmin, admin;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'api_rest') THEN
    GRANT SELECT ON vw_api_catalog, vw_api_order_summary, vw_logs_sql_api, vw_total_products_by_category TO api_rest;
  END IF;
END $$;

SELECT table_name AS vista FROM information_schema.views WHERE table_schema = 'public' ORDER BY 1;
