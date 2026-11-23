-- Aplicação manual no Supabase SQL Editor. Não aplicar sem revisar o SELECT
-- de verificação ao final.
-- A carga inicial está estimada em aproximadamente 15 segundos; o SELECT final
-- também informa o tempo real de cada cálculo nesta execução.
BEGIN;

-- Estas tabelas guardam snapshots; as funções existentes não são alteradas.
CREATE TABLE IF NOT EXISTS public.campaign_email_rollup_cache (
  campanha_id uuid NOT NULL REFERENCES public.campanha(id) ON DELETE CASCADE,
  is_lembrete boolean NOT NULL,
  destinatarios bigint NOT NULL DEFAULT 0,
  enviados bigint NOT NULL DEFAULT 0,
  entregues bigint NOT NULL DEFAULT 0,
  aberturas bigint NOT NULL DEFAULT 0,
  cliques bigint NOT NULL DEFAULT 0,
  bounces bigint NOT NULL DEFAULT 0,
  "bouncesPermanentes" bigint NOT NULL DEFAULT 0,
  "bouncesTemporarios" bigint NOT NULL DEFAULT 0,
  "bouncesIndeterminados" bigint NOT NULL DEFAULT 0,
  reclamacoes bigint NOT NULL DEFAULT 0,
  descadastros bigint NOT NULL DEFAULT 0,
  calculado_em timestamptz NOT NULL,
  CONSTRAINT campaign_email_rollup_cache_pkey
    PRIMARY KEY (campanha_id, is_lembrete)
);

CREATE TABLE IF NOT EXISTS public.account_campaign_reputation_cache (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  metricas jsonb NOT NULL,
  calculado_em timestamptz NOT NULL
);

ALTER TABLE public.campaign_email_rollup_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_campaign_reputation_cache ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.campaign_email_rollup_cache
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.account_campaign_reputation_cache
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.campaign_email_rollup_cache TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.account_campaign_reputation_cache TO service_role;

COMMENT ON TABLE public.campaign_email_rollup_cache IS
  'Snapshots de campaign_email_rollups, por campanha e tipo de envio.';
COMMENT ON TABLE public.account_campaign_reputation_cache IS
  'Snapshot de account_campaign_reputation_counts_14d.';

CREATE TEMP TABLE campaign_email_rollup_live (
  campanha_id uuid NOT NULL,
  is_lembrete boolean NOT NULL,
  destinatarios bigint NOT NULL,
  enviados bigint NOT NULL,
  entregues bigint NOT NULL,
  aberturas bigint NOT NULL,
  cliques bigint NOT NULL,
  bounces bigint NOT NULL,
  "bouncesPermanentes" bigint NOT NULL,
  "bouncesTemporarios" bigint NOT NULL,
  "bouncesIndeterminados" bigint NOT NULL,
  reclamacoes bigint NOT NULL,
  descadastros bigint NOT NULL,
  calculado_em timestamptz NOT NULL,
  PRIMARY KEY (campanha_id, is_lembrete)
) ON COMMIT DROP;

CREATE TEMP TABLE account_campaign_reputation_live (
  id smallint PRIMARY KEY,
  metricas jsonb NOT NULL,
  calculado_em timestamptz NOT NULL
) ON COMMIT DROP;

CREATE TEMP TABLE campaign_metrics_calculation_time (
  calculo text PRIMARY KEY,
  duracao_ms bigint NOT NULL
) ON COMMIT DROP;

DO $seed_campaign_metrics_cache$
DECLARE
  v_campaign_ids uuid[];
  v_started_at timestamptz;
  v_calculated_at timestamptz;
BEGIN
  SELECT COALESCE(array_agg(id), '{}'::uuid[])
  INTO v_campaign_ids
  FROM public.campanha;

  v_started_at := clock_timestamp();
  INSERT INTO campaign_email_rollup_live (
    campanha_id, is_lembrete, destinatarios, enviados, entregues,
    aberturas, cliques, bounces, "bouncesPermanentes",
    "bouncesTemporarios", "bouncesIndeterminados", reclamacoes,
    descadastros, calculado_em
  )
  SELECT
    r.campanha_id, false, r.destinatarios, r.enviados, r.entregues,
    r.aberturas, r.cliques, r.bounces, r."bouncesPermanentes",
    r."bouncesTemporarios", r."bouncesIndeterminados", r.reclamacoes,
    r.descadastros, clock_timestamp()
  FROM public.campaign_email_rollups(v_campaign_ids, false) AS r;
  INSERT INTO campaign_metrics_calculation_time
  VALUES (
    'campaign_email_rollups_principal',
    GREATEST(0, (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint)
  );

  v_started_at := clock_timestamp();
  INSERT INTO campaign_email_rollup_live (
    campanha_id, is_lembrete, destinatarios, enviados, entregues,
    aberturas, cliques, bounces, "bouncesPermanentes",
    "bouncesTemporarios", "bouncesIndeterminados", reclamacoes,
    descadastros, calculado_em
  )
  SELECT
    r.campanha_id, true, r.destinatarios, r.enviados, r.entregues,
    r.aberturas, r.cliques, r.bounces, r."bouncesPermanentes",
    r."bouncesTemporarios", r."bouncesIndeterminados", r.reclamacoes,
    r.descadastros, clock_timestamp()
  FROM public.campaign_email_rollups(v_campaign_ids, true) AS r;
  INSERT INTO campaign_metrics_calculation_time
  VALUES (
    'campaign_email_rollups_lembrete',
    GREATEST(0, (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint)
  );

  v_started_at := clock_timestamp();
  INSERT INTO account_campaign_reputation_live (id, metricas, calculado_em)
  SELECT 1, public.account_campaign_reputation_counts_14d(), clock_timestamp();
  INSERT INTO campaign_metrics_calculation_time
  VALUES (
    'account_campaign_reputation_counts_14d',
    GREATEST(0, (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint)
  );

  v_calculated_at := clock_timestamp();
  UPDATE campaign_email_rollup_live
  SET calculado_em = v_calculated_at;

  -- Keep a cache row for every campaign and both send types, even when the
  -- existing function has no result row for an empty campaign.
  INSERT INTO campaign_email_rollup_live (
    campanha_id, is_lembrete, destinatarios, enviados, entregues,
    aberturas, cliques, bounces, "bouncesPermanentes",
    "bouncesTemporarios", "bouncesIndeterminados", reclamacoes,
    descadastros, calculado_em
  )
  SELECT
    c.id, send_type.is_lembrete, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    v_calculated_at
  FROM public.campanha AS c
  CROSS JOIN (VALUES (false), (true)) AS send_type(is_lembrete)
  WHERE NOT EXISTS (
    SELECT 1
    FROM campaign_email_rollup_live AS live
    WHERE live.campanha_id = c.id
      AND live.is_lembrete = send_type.is_lembrete
  );

  UPDATE account_campaign_reputation_live
  SET calculado_em = v_calculated_at;
END;
$seed_campaign_metrics_cache$;

INSERT INTO public.campaign_email_rollup_cache (
  campanha_id, is_lembrete, destinatarios, enviados, entregues,
  aberturas, cliques, bounces, "bouncesPermanentes",
  "bouncesTemporarios", "bouncesIndeterminados", reclamacoes,
  descadastros, calculado_em
)
SELECT
  campanha_id, is_lembrete, destinatarios, enviados, entregues,
  aberturas, cliques, bounces, "bouncesPermanentes",
  "bouncesTemporarios", "bouncesIndeterminados", reclamacoes,
  descadastros, calculado_em
FROM campaign_email_rollup_live
ON CONFLICT (campanha_id, is_lembrete) DO UPDATE SET
  destinatarios = EXCLUDED.destinatarios,
  enviados = EXCLUDED.enviados,
  entregues = EXCLUDED.entregues,
  aberturas = EXCLUDED.aberturas,
  cliques = EXCLUDED.cliques,
  bounces = EXCLUDED.bounces,
  "bouncesPermanentes" = EXCLUDED."bouncesPermanentes",
  "bouncesTemporarios" = EXCLUDED."bouncesTemporarios",
  "bouncesIndeterminados" = EXCLUDED."bouncesIndeterminados",
  reclamacoes = EXCLUDED.reclamacoes,
  descadastros = EXCLUDED.descadastros,
  calculado_em = EXCLUDED.calculado_em;

INSERT INTO public.account_campaign_reputation_cache (id, metricas, calculado_em)
SELECT id, metricas, calculado_em
FROM account_campaign_reputation_live
ON CONFLICT (id) DO UPDATE SET
  metricas = EXCLUDED.metricas,
  calculado_em = EXCLUDED.calculado_em;

DO $verify_campaign_metrics_cache$
DECLARE
  v_rollup_mismatches bigint;
  v_reputation_mismatches bigint;
BEGIN
  SELECT count(*)
  INTO v_rollup_mismatches
  FROM campaign_email_rollup_live AS live
  FULL JOIN public.campaign_email_rollup_cache AS cached
    ON cached.campanha_id = live.campanha_id
   AND cached.is_lembrete = live.is_lembrete
  WHERE live.campanha_id IS NULL
     OR cached.campanha_id IS NULL
     OR cached.destinatarios IS DISTINCT FROM live.destinatarios
     OR cached.enviados IS DISTINCT FROM live.enviados
     OR cached.entregues IS DISTINCT FROM live.entregues
     OR cached.aberturas IS DISTINCT FROM live.aberturas
     OR cached.cliques IS DISTINCT FROM live.cliques
     OR cached.bounces IS DISTINCT FROM live.bounces
     OR cached."bouncesPermanentes" IS DISTINCT FROM live."bouncesPermanentes"
     OR cached."bouncesTemporarios" IS DISTINCT FROM live."bouncesTemporarios"
     OR cached."bouncesIndeterminados" IS DISTINCT FROM live."bouncesIndeterminados"
     OR cached.reclamacoes IS DISTINCT FROM live.reclamacoes
     OR cached.descadastros IS DISTINCT FROM live.descadastros;

  SELECT count(*)
  INTO v_reputation_mismatches
  FROM account_campaign_reputation_live AS live
  FULL JOIN public.account_campaign_reputation_cache AS cached
    ON cached.id = live.id
  WHERE live.id IS NULL
     OR cached.id IS NULL
     OR cached.metricas IS DISTINCT FROM live.metricas;

  IF v_rollup_mismatches <> 0 OR v_reputation_mismatches <> 0 THEN
    RAISE EXCEPTION
      'Cache diverge do resultado calculado: rollups=%, reputação=%',
      v_rollup_mismatches, v_reputation_mismatches;
  END IF;
END;
$verify_campaign_metrics_cache$;

-- O SQL Editor retorna apenas o último SELECT. A comparação e a medição ficam
-- nesta transação, e o resultado é exibido antes do COMMIT.
SELECT
  (SELECT count(*) FROM public.campaign_email_rollup_cache) AS campaign_cache_rows,
  (SELECT count(*) FROM public.account_campaign_reputation_cache) AS reputation_cache_rows,
  (SELECT count(*) FROM campaign_email_rollup_live) AS expected_campaign_rows,
  (SELECT count(*) FROM campaign_email_rollup_live AS live
    JOIN public.campaign_email_rollup_cache AS cached
      USING (campanha_id, is_lembrete)
    WHERE cached.destinatarios IS DISTINCT FROM live.destinatarios
       OR cached.enviados IS DISTINCT FROM live.enviados
       OR cached.entregues IS DISTINCT FROM live.entregues
       OR cached.aberturas IS DISTINCT FROM live.aberturas
       OR cached.cliques IS DISTINCT FROM live.cliques
       OR cached.bounces IS DISTINCT FROM live.bounces
       OR cached."bouncesPermanentes" IS DISTINCT FROM live."bouncesPermanentes"
       OR cached."bouncesTemporarios" IS DISTINCT FROM live."bouncesTemporarios"
       OR cached."bouncesIndeterminados" IS DISTINCT FROM live."bouncesIndeterminados"
       OR cached.reclamacoes IS DISTINCT FROM live.reclamacoes
       OR cached.descadastros IS DISTINCT FROM live.descadastros
  ) AS campaign_value_mismatches,
  (SELECT count(*) FROM account_campaign_reputation_live AS live
    JOIN public.account_campaign_reputation_cache AS cached USING (id)
    WHERE cached.metricas IS DISTINCT FROM live.metricas
  ) AS reputation_value_mismatches,
  (SELECT duracao_ms FROM campaign_metrics_calculation_time
    WHERE calculo = 'campaign_email_rollups_principal') AS rollup_principal_ms,
  (SELECT duracao_ms FROM campaign_metrics_calculation_time
    WHERE calculo = 'campaign_email_rollups_lembrete') AS rollup_lembrete_ms,
  (SELECT duracao_ms FROM campaign_metrics_calculation_time
    WHERE calculo = 'account_campaign_reputation_counts_14d') AS reputation_ms,
  (SELECT sum(duracao_ms) FROM campaign_metrics_calculation_time) AS total_calculation_ms;

COMMIT;
