-- Read-only timing check for Supabase SQL Editor.
-- It calls the existing metric functions but does not update persistent rows.
-- The full cycle runs first so its timing is not warmed by the typical cycle.
BEGIN;

CREATE TEMP TABLE campaign_metrics_refresh_timing (
  scenario text NOT NULL,
  calculo text NOT NULL,
  duracao_ms bigint NOT NULL,
  campanhas integer NOT NULL,
  campanhas_com_lembrete integer NOT NULL
) ON COMMIT DROP;

DO $measure_campaign_metrics_refresh$
DECLARE
  v_all_ids uuid[];
  v_non_terminal_ids uuid[];
  v_reminder_ids uuid[];
  v_started_at timestamptz;
  v_scenario_started_at timestamptz;
  v_reminder_lookup_ms bigint;
  v_rollup_ms bigint;
  v_reminder_ms bigint;
  v_reputation_ms bigint;
  v_row_count bigint;
  v_campaign_count integer;
  v_reminder_campaign_count integer;
BEGIN
  SELECT
    COALESCE(array_agg(id ORDER BY id), '{}'::uuid[]),
    COALESCE(
      array_agg(id ORDER BY id) FILTER (
        WHERE status NOT IN ('concluida', 'cancelada')
      ),
      '{}'::uuid[]
    )
  INTO v_all_ids, v_non_terminal_ids
  FROM public.campanha;

  -- Full cycle: all campaigns, including campaigns due only every six hours.
  v_scenario_started_at := clock_timestamp();

  v_started_at := clock_timestamp();
  SELECT COALESCE(array_agg(campaign_id ORDER BY campaign_id), '{}'::uuid[])
  INTO v_reminder_ids
  FROM unnest(v_all_ids) AS campaign_ids(campaign_id)
  WHERE EXISTS (
    SELECT 1
    FROM public.destinatario AS recipient
    WHERE recipient.campanha_id = campaign_ids.campaign_id
      AND recipient.is_lembrete = true
  );
  v_reminder_lookup_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  v_campaign_count := cardinality(v_all_ids);
  v_reminder_campaign_count := cardinality(v_reminder_ids);

  v_started_at := clock_timestamp();
  IF v_campaign_count > 0 THEN
    SELECT count(*) INTO v_row_count
    FROM public.campaign_email_rollups(v_all_ids, false);
  ELSE
    v_row_count := 0;
  END IF;
  v_rollup_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES ('ciclo_completo', 'rollup_principal', v_rollup_ms,
    v_campaign_count, v_reminder_campaign_count);

  v_started_at := clock_timestamp();
  IF v_reminder_campaign_count > 0 THEN
    SELECT count(*) INTO v_row_count
    FROM public.campaign_email_rollups(v_reminder_ids, true);
  ELSE
    v_row_count := 0;
  END IF;
  v_reminder_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES ('ciclo_completo', 'rollup_lembrete', v_reminder_ms,
    v_campaign_count, v_reminder_campaign_count);

  v_started_at := clock_timestamp();
  PERFORM public.account_campaign_reputation_counts_14d();
  v_reputation_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES ('ciclo_completo', 'reputacao', v_reputation_ms,
    v_campaign_count, v_reminder_campaign_count);

  INSERT INTO campaign_metrics_refresh_timing
  VALUES (
    'ciclo_completo',
    'busca_lembretes',
    v_reminder_lookup_ms,
    v_campaign_count,
    v_reminder_campaign_count
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES (
    'ciclo_completo',
    'total',
    GREATEST(
      0,
      (extract(epoch FROM clock_timestamp() - v_scenario_started_at) * 1000)::bigint
    ),
    v_campaign_count,
    v_reminder_campaign_count
  );

  -- Typical cycle: only non-terminal campaigns; skips reminder rollups when
  -- that campaign has no recipient with is_lembrete=true.
  v_scenario_started_at := clock_timestamp();

  v_started_at := clock_timestamp();
  SELECT COALESCE(
    array_agg(campaign_id ORDER BY campaign_id),
    '{}'::uuid[]
  )
  INTO v_reminder_ids
  FROM unnest(v_non_terminal_ids) AS campaign_ids(campaign_id)
  WHERE EXISTS (
    SELECT 1
    FROM public.destinatario AS recipient
    WHERE recipient.campanha_id = campaign_ids.campaign_id
      AND recipient.is_lembrete = true
  );
  v_reminder_lookup_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  v_campaign_count := cardinality(v_non_terminal_ids);
  v_reminder_campaign_count := cardinality(v_reminder_ids);

  v_started_at := clock_timestamp();
  IF v_campaign_count > 0 THEN
    SELECT count(*) INTO v_row_count
    FROM public.campaign_email_rollups(v_non_terminal_ids, false);
  ELSE
    v_row_count := 0;
  END IF;
  v_rollup_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES ('ciclo_tipico', 'rollup_principal', v_rollup_ms,
    v_campaign_count, v_reminder_campaign_count);

  v_started_at := clock_timestamp();
  IF v_reminder_campaign_count > 0 THEN
    SELECT count(*) INTO v_row_count
    FROM public.campaign_email_rollups(v_reminder_ids, true);
  ELSE
    v_row_count := 0;
  END IF;
  v_reminder_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES ('ciclo_tipico', 'rollup_lembrete', v_reminder_ms,
    v_campaign_count, v_reminder_campaign_count);

  v_started_at := clock_timestamp();
  PERFORM public.account_campaign_reputation_counts_14d();
  v_reputation_ms := GREATEST(
    0,
    (extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::bigint
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES ('ciclo_tipico', 'reputacao', v_reputation_ms,
    v_campaign_count, v_reminder_campaign_count);

  INSERT INTO campaign_metrics_refresh_timing
  VALUES (
    'ciclo_tipico',
    'busca_lembretes',
    v_reminder_lookup_ms,
    v_campaign_count,
    v_reminder_campaign_count
  );
  INSERT INTO campaign_metrics_refresh_timing
  VALUES (
    'ciclo_tipico',
    'total',
    GREATEST(
      0,
      (extract(epoch FROM clock_timestamp() - v_scenario_started_at) * 1000)::bigint
    ),
    v_campaign_count,
    v_reminder_campaign_count
  );
END;
$measure_campaign_metrics_refresh$;

-- SQL Editor returns only this final result. It appears before COMMIT.
SELECT
  scenario,
  max(campanhas) AS campanhas,
  max(campanhas_com_lembrete) AS campanhas_com_lembrete,
  max(duracao_ms) FILTER (WHERE calculo = 'rollup_principal')
    AS rollup_principal_ms,
  max(duracao_ms) FILTER (WHERE calculo = 'rollup_lembrete')
    AS rollup_lembrete_ms,
  max(duracao_ms) FILTER (WHERE calculo = 'reputacao')
    AS reputacao_ms,
  max(duracao_ms) FILTER (WHERE calculo = 'busca_lembretes')
    AS busca_lembretes_ms,
  max(duracao_ms) FILTER (WHERE calculo = 'total')
    AS total_ms
FROM campaign_metrics_refresh_timing
GROUP BY scenario
ORDER BY CASE scenario WHEN 'ciclo_tipico' THEN 1 ELSE 2 END;

COMMIT;
