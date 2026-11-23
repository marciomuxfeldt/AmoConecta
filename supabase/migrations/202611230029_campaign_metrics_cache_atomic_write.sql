-- Apply after 202611220028_campaign_metrics_scale.sql.
-- This adds one transactional writer; it does not change metric calculations.
BEGIN;

CREATE OR REPLACE FUNCTION public.persist_campaign_metrics_cache(
  p_rollups jsonb,
  p_reputation jsonb,
  p_update_reputation boolean,
  p_calculated_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF p_rollups IS NULL OR jsonb_typeof(p_rollups) <> 'array' THEN
    RAISE EXCEPTION 'p_rollups precisa ser um array JSON';
  END IF;
  IF p_update_reputation IS NULL THEN
    RAISE EXCEPTION 'p_update_reputation não pode ser nulo';
  END IF;
  IF p_reputation IS NULL OR jsonb_typeof(p_reputation) <> 'object' THEN
    RAISE EXCEPTION 'p_reputation precisa ser um objeto JSON';
  END IF;
  IF p_calculated_at IS NULL THEN
    RAISE EXCEPTION 'p_calculated_at não pode ser nulo';
  END IF;

  INSERT INTO public.campaign_email_rollup_cache (
    campanha_id, is_lembrete, destinatarios, enviados, entregues,
    aberturas, cliques, bounces, "bouncesPermanentes",
    "bouncesTemporarios", "bouncesIndeterminados", reclamacoes,
    descadastros, calculado_em
  )
  SELECT
    row_data.campanha_id, row_data.is_lembrete, row_data.destinatarios,
    row_data.enviados, row_data.entregues, row_data.aberturas,
    row_data.cliques, row_data.bounces, row_data."bouncesPermanentes",
    row_data."bouncesTemporarios", row_data."bouncesIndeterminados",
    row_data.reclamacoes, row_data.descadastros, p_calculated_at
  FROM jsonb_to_recordset(p_rollups) AS row_data(
    campanha_id uuid,
    is_lembrete boolean,
    destinatarios bigint,
    enviados bigint,
    entregues bigint,
    aberturas bigint,
    cliques bigint,
    bounces bigint,
    "bouncesPermanentes" bigint,
    "bouncesTemporarios" bigint,
    "bouncesIndeterminados" bigint,
    reclamacoes bigint,
    descadastros bigint
  )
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

  IF p_update_reputation THEN
    INSERT INTO public.account_campaign_reputation_cache (
      id, metricas, calculado_em
    )
    VALUES (1, p_reputation, p_calculated_at)
    ON CONFLICT (id) DO UPDATE SET
      metricas = EXCLUDED.metricas,
      calculado_em = EXCLUDED.calculado_em;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.persist_campaign_metrics_cache(
  jsonb, jsonb, boolean, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.persist_campaign_metrics_cache(
  jsonb, jsonb, boolean, timestamptz
) TO service_role;

COMMENT ON FUNCTION public.persist_campaign_metrics_cache(
  jsonb, jsonb, boolean, timestamptz
) IS
  'Persiste rollups e, quando devido, reputação em uma única transação.';

COMMIT;
