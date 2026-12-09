-- 03_triggers_auditoria.sql · Unidad 3
-- Adapta a PostgreSQL los 72 triggers de auditoría de MySQL (AFTER INSERT/UPDATE/DELETE → tb_logs),
-- que no se migraron en la Unidad 2. Una sola función genérica cubre las 24 tablas de negocio.
--
-- Contexto del actor: la API abre una transacción y ejecuta
--   SELECT set_config('app.request_id', ..., true), set_config('app.actor_id', ..., true), ...
-- El tercer parámetro true limita el valor a ESA transacción, así no se "contamina" otra petición
-- que reutilice la misma conexión del pool. Si no hay contexto (pgAdmin, psql), se registra
-- source='database', actor nulo y db_user = usuario técnico real.
--
-- Datos sensibles: password, provider_method_ref y gateway_response nunca se copian a la bitácora.
-- tb_logs no tiene trigger de auditoría (no hay auditoría recursiva).
--
-- Ejecutar:
--   docker exec -i pg_240628 psql -U "$PG_ADMIN_USER" -d db_test_u2 -v ON_ERROR_STOP=1 < sql/03_triggers_auditoria.sql

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION fn_ctx(name text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.' || name, true), '')
$$;

CREATE OR REPLACE FUNCTION fn_redact(doc jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN doc IS NULL THEN NULL ELSE
    doc - 'password'
        || CASE WHEN doc ? 'provider_method_ref' THEN jsonb_build_object('provider_method_ref', '***') ELSE '{}'::jsonb END
        || CASE WHEN doc ? 'gateway_response' THEN jsonb_build_object('gateway_response', '***') ELSE '{}'::jsonb END
  END
$$;

-- TG_ARGV: columnas de la llave primaria (una o varias)
CREATE OR REPLACE FUNCTION fn_audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  v_row jsonb := coalesce(v_new, v_old);
  v_id text;
  v_changed text;
  v_op text := CASE TG_OP WHEN 'INSERT' THEN 'Create' WHEN 'UPDATE' THEN 'Update' ELSE 'Delete' END;
  v_source text := coalesce(fn_ctx('source'), 'database');
BEGIN
  SELECT string_agg(k || '=' || coalesce(v_row ->> k, 'null'), ',') INTO v_id
    FROM unnest(TG_ARGV) AS k;

  IF TG_OP = 'UPDATE' THEN
    SELECT string_agg(n.key, ', ' ORDER BY n.key) INTO v_changed
      FROM jsonb_each(v_new) n
     WHERE n.value IS DISTINCT FROM v_old -> n.key AND n.key NOT IN ('last_update');
    IF v_changed IS NULL THEN
      RETURN NULL;              -- UPDATE sin cambios reales: no se registra
    END IF;
  END IF;

  INSERT INTO tb_logs (table_name, operation, db_user, description, operation_status,
                       request_id, job_id, event_type, actor_id, actor_role, ip, engine, record_id,
                       method, endpoint, before_data, after_data, outcome, source)
  VALUES (TG_TABLE_NAME, v_op, current_user,
          left(format('%s %s %s%s', TG_TABLE_NAME, upper(TG_OP), v_id,
                      CASE WHEN v_changed IS NOT NULL THEN ': ' || v_changed ELSE '' END), 1000),
          true,
          fn_ctx('request_id'), fn_ctx('job_id'), 'data',
          fn_ctx('actor_id')::int, fn_ctx('actor_role'),
          fn_ctx('ip'), 'postgresql', left(v_id, 100),
          fn_ctx('method'), fn_ctx('endpoint'),
          fn_redact(v_old), fn_redact(v_new),
          -- 'trigger': cambio hecho dentro de una petición de la API/GraphQL/simulación (con actor)
          -- 'database': cambio directo en el motor (pgAdmin, psql) sin actor de negocio
          'SUCCESS', CASE WHEN v_source = 'database' THEN 'database' ELSE 'trigger' END);
  RETURN NULL;
END $$;

-- Crea los 3 triggers (INSERT, UPDATE, DELETE) por tabla con su llave primaria
DO $$
DECLARE
  t record;
  ev text;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      ('tb_cancellations', 'id'), ('tb_carts', 'id'), ('tb_payment_transactions', 'id'),
      ('tb_people', 'person_id'), ('tb_products', 'id'), ('tb_refunds', 'id'), ('tb_returns', 'id'),
      ('tb_seller_orders', 'id'), ('tb_shipments', 'id'), ('tb_user_addresses', 'id'), ('tb_users', 'id'),
      ('tbb_orders', 'id'), ('tbc_categories', 'id'), ('tbc_payment_methods', 'payment_method_id'),
      ('tbc_payment_methods_types', 'id'), ('tbd_address_components', 'id'),
      ('tbd_carts_items', 'cart_id'',''provider_id'',''product_id'),
      ('tbd_order_details', 'order_detail_id'), ('tbd_order_items', 'id'), ('tbd_payments', 'payment_id'),
      ('tbd_products_categories', 'category_id'',''product_id'),
      ('tbd_user_payment_methods', 'id'), ('tbd_users_offer_products', 'product_offer_id'),
      ('tbd_users_wishlist_proudcts', 'user_id'',''product_id')
    ) AS v(tbl, pk)
  LOOP
    FOREACH ev IN ARRAY ARRAY['insert', 'update', 'delete'] LOOP
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || t.tbl || '_after_' || ev, t.tbl);
      EXECUTE format('CREATE TRIGGER %I AFTER %s ON %I FOR EACH ROW EXECUTE FUNCTION fn_audit_row(''%s'')',
                     'trg_' || t.tbl || '_after_' || ev, upper(ev), t.tbl, t.pk);
    END LOOP;
  END LOOP;
END $$;

SELECT count(*) AS triggers_de_auditoria
  FROM pg_trigger WHERE tgname ~ '^trg_tb.*_after_(insert|update|delete)$' AND NOT tgisinternal;
