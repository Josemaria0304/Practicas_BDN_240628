-- 02_tb_logs_auditoria.sql · Unidad 3
-- Amplía tb_logs (sin borrar los 58,000+ registros previos) con los campos lógicos de la guía:
--   event_id, request_id, job_id, event_type, actor_id, actor_role, ip, engine, record_id,
--   method, endpoint, before_data, after_data, outcome, http_status, source, duration_ms
-- y la vuelve de solo inserción (append-only): nadie puede editar ni borrar la bitácora.
--
-- Ejecutar:
--   docker exec -i pg_240628 psql -U "$PG_ADMIN_USER" -d db_test_u2 -v ON_ERROR_STOP=1 < sql/02_tb_logs_auditoria.sql

\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS pgcrypto;

ALTER TABLE tb_logs
  ADD COLUMN IF NOT EXISTS event_id    uuid         NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS request_id  varchar(64),
  ADD COLUMN IF NOT EXISTS job_id      varchar(64),
  ADD COLUMN IF NOT EXISTS event_type  varchar(10)  NOT NULL DEFAULT 'data',
  ADD COLUMN IF NOT EXISTS actor_id    integer,
  ADD COLUMN IF NOT EXISTS actor_role  varchar(20),
  ADD COLUMN IF NOT EXISTS ip          varchar(45),
  ADD COLUMN IF NOT EXISTS engine      varchar(12)  NOT NULL DEFAULT 'postgresql',
  ADD COLUMN IF NOT EXISTS record_id   varchar(100),
  ADD COLUMN IF NOT EXISTS method      varchar(10),
  ADD COLUMN IF NOT EXISTS endpoint    varchar(255),
  ADD COLUMN IF NOT EXISTS before_data jsonb,
  ADD COLUMN IF NOT EXISTS after_data  jsonb,
  ADD COLUMN IF NOT EXISTS outcome     varchar(8)   NOT NULL DEFAULT 'SUCCESS',
  ADD COLUMN IF NOT EXISTS http_status smallint,
  ADD COLUMN IF NOT EXISTS source      varchar(12)  NOT NULL DEFAULT 'database',
  ADD COLUMN IF NOT EXISTS duration_ms integer;

-- Los registros de MySQL se conservan como origen 'legacy' y resultado según operation_status
-- (solo en la primera ejecución: después la tabla ya es de solo inserción)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_tb_logs_append_only') THEN
    UPDATE tb_logs
       SET source = 'legacy', outcome = CASE WHEN operation_status IS FALSE THEN 'ERROR' ELSE 'SUCCESS' END
     WHERE source = 'database' AND request_id IS NULL AND actor_role IS NULL;
  END IF;
END $$;

-- operation: se agregan Auth, Admin y Simulation a los cuatro valores de MySQL
DO $$
BEGIN
  IF (SELECT character_maximum_length FROM information_schema.columns
       WHERE table_name = 'tb_logs' AND column_name = 'operation') < 10 THEN
    ALTER TABLE tb_logs ALTER COLUMN operation TYPE varchar(10);
  END IF;
END $$;
ALTER TABLE tb_logs DROP CONSTRAINT IF EXISTS chk_tb_logs_operation;
ALTER TABLE tb_logs ADD CONSTRAINT chk_tb_logs_operation
  CHECK (operation IN ('Create', 'Read', 'Update', 'Delete', 'Auth', 'Admin', 'Simulation'));

ALTER TABLE tb_logs DROP CONSTRAINT IF EXISTS chk_tb_logs_outcome;
ALTER TABLE tb_logs ADD CONSTRAINT chk_tb_logs_outcome CHECK (outcome IN ('SUCCESS', 'DENIED', 'ERROR', 'PENDING'));
ALTER TABLE tb_logs DROP CONSTRAINT IF EXISTS chk_tb_logs_event_type;
ALTER TABLE tb_logs ADD CONSTRAINT chk_tb_logs_event_type CHECK (event_type IN ('data', 'access', 'request'));
ALTER TABLE tb_logs DROP CONSTRAINT IF EXISTS chk_tb_logs_source;
ALTER TABLE tb_logs ADD CONSTRAINT chk_tb_logs_source
  CHECK (source IN ('trigger', 'api', 'graphql', 'simulation', 'database', 'legacy'));

ALTER TABLE tb_logs DROP CONSTRAINT IF EXISTS uq_tb_logs_event_id;
ALTER TABLE tb_logs ADD CONSTRAINT uq_tb_logs_event_id UNIQUE (event_id);

COMMENT ON TABLE tb_logs IS 'Bitácora SQL de solo inserción: triggers (cambios de datos) y API (lecturas, accesos denegados, errores).';

-- Índices para los filtros de GET /api/v1/logs/sql
CREATE INDEX IF NOT EXISTS ix_tb_logs_operation_date ON tb_logs (operation_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_tb_logs_request_id     ON tb_logs (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_tb_logs_job_id         ON tb_logs (job_id) WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_tb_logs_actor_date     ON tb_logs (actor_id, operation_date DESC);
CREATE INDEX IF NOT EXISTS ix_tb_logs_role_op_date   ON tb_logs (actor_role, operation, operation_date DESC);
CREATE INDEX IF NOT EXISTS ix_tb_logs_outcome_date   ON tb_logs (outcome, operation_date DESC);
CREATE INDEX IF NOT EXISTS ix_tb_logs_table_date     ON tb_logs (table_name, operation_date DESC);

-- Solo inserción: bloquea UPDATE, DELETE y TRUNCATE para cualquier usuario
CREATE OR REPLACE FUNCTION fn_tb_logs_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'tb_logs es de solo inserción: % no permitido', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

DROP TRIGGER IF EXISTS trg_tb_logs_append_only ON tb_logs;
CREATE TRIGGER trg_tb_logs_append_only BEFORE UPDATE OR DELETE ON tb_logs
  FOR EACH ROW EXECUTE FUNCTION fn_tb_logs_append_only();
DROP TRIGGER IF EXISTS trg_tb_logs_no_truncate ON tb_logs;
CREATE TRIGGER trg_tb_logs_no_truncate BEFORE TRUNCATE ON tb_logs
  FOR EACH STATEMENT EXECUTE FUNCTION fn_tb_logs_append_only();

SELECT source, outcome, count(*) FROM tb_logs GROUP BY 1, 2 ORDER BY 1, 2;
