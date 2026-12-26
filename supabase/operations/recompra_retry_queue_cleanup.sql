-- Uso manual pelo operador no SQL Editor do Supabase.
-- Ensaie primeiro no banco de teste. Os números exibidos são do banco em que
-- este script for executado; não são uma contagem previamente consultada.
-- Muda somente status='pendente' e tentativas>0 da campanha RECOMPRA indicada.
-- Não apaga destinatários, não toca em RECUPERAR e não altera histórico.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TEMP TABLE recompra_retry_cleanup_eligible (
  id uuid PRIMARY KEY
) ON COMMIT DROP;

CREATE TEMP TABLE recompra_retry_cleanup_changed (
  id uuid PRIMARY KEY
) ON COMMIT DROP;

CREATE TEMP TABLE recompra_retry_cleanup_counts (
  antes bigint NOT NULL,
  alterados bigint NOT NULL DEFAULT 0,
  depois bigint
) ON COMMIT DROP;

-- Congela e bloqueia exatamente as linhas elegíveis antes da contagem.
INSERT INTO recompra_retry_cleanup_eligible (id)
SELECT d.id
FROM public.destinatario AS d
WHERE d.campanha_id = 'b173e11e-1f41-4d6d-86df-5fe8785a0dd0'
  AND d.status = 'pendente'
  AND d.tentativas > 0
FOR UPDATE;

INSERT INTO recompra_retry_cleanup_counts (antes)
SELECT count(*) FROM recompra_retry_cleanup_eligible;

-- Atualiza apenas o status. ID, tentativas, e-mail, eventos e histórico ficam.
WITH moved AS (
  UPDATE public.destinatario AS d
  SET status = 'erro'
  FROM recompra_retry_cleanup_eligible AS eligible
  WHERE d.id = eligible.id
    AND d.campanha_id = 'b173e11e-1f41-4d6d-86df-5fe8785a0dd0'
    AND d.status = 'pendente'
    AND d.tentativas > 0
  RETURNING d.id
)
INSERT INTO recompra_retry_cleanup_changed (id)
SELECT id FROM moved;

UPDATE recompra_retry_cleanup_counts
SET alterados = (SELECT count(*) FROM recompra_retry_cleanup_changed),
    depois = (
      SELECT count(*)
      FROM public.destinatario AS d
      WHERE d.campanha_id = 'b173e11e-1f41-4d6d-86df-5fe8785a0dd0'
        AND d.status = 'pendente'
        AND d.tentativas > 0
    );

-- Revise antes, alterados e depois na mesma transação.
SELECT antes, alterados, depois
FROM recompra_retry_cleanup_counts;

COMMIT;

-- Relatórios separados, após a transação. Reserva vencida usa o mesmo fallback
-- do worker: coalesce(processando_em, criado_em) com mais de 15 minutos.
SELECT
  'RECUPERAR' AS campanha,
  count(*) AS total_processando,
  count(*) FILTER (
    WHERE coalesce(d.processando_em, d.criado_em) < now() - interval '15 minutes'
  ) AS reservas_vencidas_15m
FROM public.destinatario AS d
WHERE d.campanha_id = '474930ff-c12b-4261-98c3-ba4152426d57'
  AND d.status = 'processando';

SELECT
  'RECOMPRA' AS campanha,
  count(*) AS total_processando,
  count(*) FILTER (
    WHERE coalesce(d.processando_em, d.criado_em) < now() - interval '15 minutes'
  ) AS reservas_vencidas_15m
FROM public.destinatario AS d
WHERE d.campanha_id = 'b173e11e-1f41-4d6d-86df-5fe8785a0dd0'
  AND d.status = 'processando';
