-- Aplicação manual no Supabase SQL Editor. Não aplicar sem revisar o resultado
-- do bloco de verificação no fim desta migração.
BEGIN;

-- Direct email keys are safe only while both write-path invariants hold.
-- Do not add an evento_email constraint: webhook rows must remain storable.
DO $assert_normalized_emails$
DECLARE
  v_eventos_divergentes bigint;
  v_destinatarios_divergentes bigint;
BEGIN
  SELECT count(*) INTO v_eventos_divergentes
  FROM public.evento_email
  WHERE email IS DISTINCT FROM public.normalize_email(email);

  SELECT count(*) INTO v_destinatarios_divergentes
  FROM public.destinatario
  WHERE email IS DISTINCT FROM public.normalize_email(email);

  RAISE NOTICE
    'Verificação da normalização: evento_email=%, destinatario=%',
    v_eventos_divergentes, v_destinatarios_divergentes;

  IF v_eventos_divergentes > 0 OR v_destinatarios_divergentes > 0 THEN
    RAISE EXCEPTION
      'Migração interrompida: e-mails divergentes (evento_email=%, destinatario=%)',
      v_eventos_divergentes, v_destinatarios_divergentes;
  END IF;
END;
$assert_normalized_emails$;

-- Freeze the currently installed rollup before replacing it. This is the
-- current SQL implementation, not the older JavaScript screen calculation.
CREATE OR REPLACE FUNCTION pg_temp.campaign_email_rollups_previous(
  p_campaign_ids uuid[], p_is_reminder boolean
) RETURNS TABLE (
  campanha_id uuid, destinatarios bigint, enviados bigint, entregues bigint,
  aberturas bigint, cliques bigint, bounces bigint, "bouncesPermanentes" bigint,
  "bouncesTemporarios" bigint, "bouncesIndeterminados" bigint,
  reclamacoes bigint, descadastros bigint
)
LANGUAGE sql STABLE SET search_path=public AS $$
  WITH facts AS (
    SELECT d.campanha_id, public.normalize_email(d.email), 1 AS recipients,
      d.enviado_em IS NOT NULL OR d.status IN ('enviado','entregue','aberto','clicado','bounce') AS sent,
      d.entregue_em IS NOT NULL OR d.status IN ('entregue','aberto','clicado') AS delivered,
      d.aberto_em IS NOT NULL AS opened, d.clicado_em IS NOT NULL AS clicked,
      d.status='bounce' AS bounced, 0 AS severity, false AS complained,
      d.descadastrado_em IS NOT NULL AS unsubscribed
    FROM public.destinatario d
    WHERE d.campanha_id=ANY(p_campaign_ids) AND d.is_lembrete=p_is_reminder
      AND nullif(public.normalize_email(d.email),'') IS NOT NULL
    UNION ALL
    SELECT e.campanha_id, public.normalize_email(e.email), 0,
      e.tipo='email.sent',
      e.tipo IN ('email.delivered','email.opened','email.clicked','email.complained'),
      e.tipo='email.opened', e.tipo='email.clicked', e.tipo='email.bounced',
      CASE WHEN e.tipo<>'email.bounced' THEN 0
        WHEN e.bounce_permanente IS TRUE OR lower(btrim(e.bounce_tipo_bruto)) IN ('permanent','hard') THEN 3
        WHEN lower(btrim(e.bounce_tipo_bruto)) IN ('transient','temporary','soft','delayed') THEN 2
        ELSE 1 END,
      e.tipo='email.complained', false
    FROM public.evento_email e
    WHERE e.campanha_id=ANY(p_campaign_ids)
      AND nullif(public.normalize_email(e.email),'') IS NOT NULL
  ), contacts AS (
    SELECT f.campanha_id,f.email,sum(recipients) AS recipients,
      bool_or(sent) AS sent, bool_or(delivered) AS delivered,
      bool_or(opened) AS opened, bool_or(clicked) AS clicked,
      bool_or(bounced) AS bounced, max(severity) AS severity,
      bool_or(complained) AS complained, bool_or(unsubscribed) AS unsubscribed
    FROM facts f GROUP BY f.campanha_id,f.email
  )
  SELECT c.campanha_id,sum(c.recipients)::bigint,
    count(*) FILTER(WHERE sent),count(*) FILTER(WHERE delivered),
    count(*) FILTER(WHERE opened),count(*) FILTER(WHERE clicked),
    count(*) FILTER(WHERE bounced),
    count(*) FILTER(WHERE bounced AND severity=3),
    count(*) FILTER(WHERE bounced AND severity=2),
    count(*) FILTER(WHERE bounced AND severity IN (0,1)),
    count(*) FILTER(WHERE complained),count(*) FILTER(WHERE unsubscribed)
  FROM contacts c GROUP BY c.campanha_id;
$$;

-- Freeze the currently installed 14-day reputation calculation for a
-- field-for-field JSON comparison after replacing its correlated EXISTS.
CREATE OR REPLACE FUNCTION pg_temp.account_campaign_reputation_counts_14d_previous()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH bounds AS (
    SELECT now() - interval '14 days' AS periodo_inicio, now() AS periodo_fim
  ),
  cohort AS (
    SELECT d.id, d.resend_email_id, d.entregue_em
    FROM public.destinatario d
    CROSS JOIN bounds b
    WHERE d.enviado_em >= b.periodo_inicio
      AND d.enviado_em < b.periodo_fim
  ),
  totals AS (
    SELECT
      count(*)::integer AS total_enviado,
      count(*) FILTER (WHERE d.entregue_em IS NOT NULL)::integer AS total_entregue,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1
        FROM public.evento_email e
        WHERE (e.destinatario_id = d.id OR e.resend_email_id = d.resend_email_id)
          AND e.tipo = 'email.bounced'
          AND e.bounce_permanente = true
      ))::integer AS bounces_permanentes,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1
        FROM public.evento_email e
        WHERE (e.destinatario_id = d.id OR e.resend_email_id = d.resend_email_id)
          AND e.tipo = 'email.complained'
      ))::integer AS reclamacoes
    FROM cohort d
  )
  SELECT jsonb_build_object(
    'periodo_inicio', b.periodo_inicio,
    'periodo_fim', b.periodo_fim,
    'total_enviado', t.total_enviado,
    'total_entregue', t.total_entregue,
    'bounces_permanentes', t.bounces_permanentes,
    'reclamacoes', t.reclamacoes
  )
  FROM bounds b CROSS JOIN totals t;
$$;

-- The validated recipient constraint and the event email trigger guarantee
-- the stored keys already equal normalize_email(email); avoid normalizing each
-- row again. Attribution and all metric definitions remain unchanged.
CREATE OR REPLACE FUNCTION public.campaign_email_rollups(
  p_campaign_ids uuid[], p_is_reminder boolean DEFAULT false
) RETURNS TABLE (
  campanha_id uuid, destinatarios bigint, enviados bigint, entregues bigint,
  aberturas bigint, cliques bigint, bounces bigint, "bouncesPermanentes" bigint,
  "bouncesTemporarios" bigint, "bouncesIndeterminados" bigint,
  reclamacoes bigint, descadastros bigint
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  WITH facts AS (
    SELECT d.campanha_id, d.email, 1 AS recipients,
      d.enviado_em IS NOT NULL OR d.status IN ('enviado','entregue','aberto','clicado','bounce') AS sent,
      d.entregue_em IS NOT NULL OR d.status IN ('entregue','aberto','clicado') AS delivered,
      d.aberto_em IS NOT NULL AS opened, d.clicado_em IS NOT NULL AS clicked,
      d.status='bounce' AS bounced, 0 AS severity, false AS complained,
      d.descadastrado_em IS NOT NULL AS unsubscribed
    FROM public.destinatario d
    WHERE d.campanha_id=ANY(p_campaign_ids) AND d.is_lembrete=p_is_reminder
      AND nullif(d.email,'') IS NOT NULL
    UNION ALL
    -- Events remain attributed to both main and reminder rollups, including
    -- events without a matching recipient row.
    SELECT e.campanha_id, e.email, 0,
      e.tipo='email.sent',
      e.tipo IN ('email.delivered','email.opened','email.clicked','email.complained'),
      e.tipo='email.opened', e.tipo='email.clicked', e.tipo='email.bounced',
      CASE WHEN e.tipo<>'email.bounced' THEN 0
        WHEN e.bounce_permanente IS TRUE OR lower(btrim(e.bounce_tipo_bruto)) IN ('permanent','hard') THEN 3
        WHEN lower(btrim(e.bounce_tipo_bruto)) IN ('transient','temporary','soft','delayed') THEN 2
        ELSE 1 END,
      e.tipo='email.complained', false
    FROM public.evento_email e
    WHERE e.campanha_id=ANY(p_campaign_ids)
      AND nullif(e.email,'') IS NOT NULL
  ), contacts AS (
    SELECT f.campanha_id,f.email,sum(recipients) AS recipients,
      bool_or(sent) AS sent, bool_or(delivered) AS delivered,
      bool_or(opened) AS opened, bool_or(clicked) AS clicked,
      bool_or(bounced) AS bounced, max(severity) AS severity,
      bool_or(complained) AS complained, bool_or(unsubscribed) AS unsubscribed
    FROM facts f GROUP BY f.campanha_id,f.email
  )
  SELECT c.campanha_id,sum(c.recipients)::bigint,
    count(*) FILTER(WHERE sent),count(*) FILTER(WHERE delivered),
    count(*) FILTER(WHERE opened),count(*) FILTER(WHERE clicked),
    count(*) FILTER(WHERE bounced),
    count(*) FILTER(WHERE bounced AND severity=3),
    count(*) FILTER(WHERE bounced AND severity=2),
    count(*) FILTER(WHERE bounced AND severity IN (0,1)),
    count(*) FILTER(WHERE complained),count(*) FILTER(WHERE unsubscribed)
  FROM contacts c GROUP BY c.campanha_id;
$$;

-- One event aggregation replaces two event lookups per recipient. UNION ALL
-- retains both original match keys; bool_or makes a double key match harmless.
-- Existing indexes on (destinatario_id,tipo) and resend_email_id are reused.
CREATE OR REPLACE FUNCTION public.account_campaign_reputation_counts_14d()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH bounds AS (
    SELECT now() - interval '14 days' AS periodo_inicio, now() AS periodo_fim
  ),
  cohort AS MATERIALIZED (
    SELECT d.id, d.resend_email_id, d.entregue_em
    FROM public.destinatario d
    CROSS JOIN bounds b
    WHERE d.enviado_em >= b.periodo_inicio
      AND d.enviado_em < b.periodo_fim
  ),
  matched_events AS (
    SELECT d.id, e.tipo, e.bounce_permanente
    FROM cohort d
    JOIN public.evento_email e ON e.destinatario_id = d.id
    WHERE e.tipo IN ('email.bounced','email.complained')

    UNION ALL

    SELECT d.id, e.tipo, e.bounce_permanente
    FROM cohort d
    JOIN public.evento_email e ON e.resend_email_id = d.resend_email_id
    WHERE d.resend_email_id IS NOT NULL
      AND e.tipo IN ('email.bounced','email.complained')
  ),
  recipient_event_flags AS (
    SELECT
      id,
      bool_or(tipo = 'email.bounced' AND bounce_permanente IS TRUE) AS bounced_permanently,
      bool_or(tipo = 'email.complained') AS complained
    FROM matched_events
    GROUP BY id
  ),
  totals AS (
    SELECT
      count(*)::integer AS total_enviado,
      count(*) FILTER (WHERE d.entregue_em IS NOT NULL)::integer AS total_entregue,
      count(*) FILTER (WHERE coalesce(e.bounced_permanently, false))::integer AS bounces_permanentes,
      count(*) FILTER (WHERE coalesce(e.complained, false))::integer AS reclamacoes
    FROM cohort d
    LEFT JOIN recipient_event_flags e ON e.id = d.id
  )
  SELECT jsonb_build_object(
    'periodo_inicio', b.periodo_inicio,
    'periodo_fim', b.periodo_fim,
    'total_enviado', t.total_enviado,
    'total_entregue', t.total_entregue,
    'bounces_permanentes', t.bounces_permanentes,
    'reclamacoes', t.reclamacoes
  )
  FROM bounds b CROSS JOIN totals t;
$$;

REVOKE ALL ON FUNCTION public.campaign_email_rollups(uuid[],boolean)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.campaign_email_rollups(uuid[],boolean)
  TO service_role;
REVOKE ALL ON FUNCTION public.account_campaign_reputation_counts_14d()
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.account_campaign_reputation_counts_14d()
  TO service_role;

-- Keep one result set for timings and exact output comparisons in the editor.
CREATE TEMP TABLE campaign_metrics_scale_verification (
  secao text NOT NULL,
  funcao text,
  duracao_ms numeric,
  limite_ms integer,
  aprovado boolean,
  campanha_id uuid,
  lembrete boolean,
  anterior jsonb,
  nova jsonb,
  iguais boolean,
  metadados jsonb
) ON COMMIT PRESERVE ROWS;

DO $measure$
DECLARE
  v_ids uuid[];
  v_started timestamptz;
  v_duration numeric;
BEGIN
  SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO v_ids
  FROM public.campanha;

  v_started := clock_timestamp();
  PERFORM * FROM public.campaign_email_rollups(v_ids,false);
  v_duration := extract(epoch FROM clock_timestamp()-v_started)*1000;
  INSERT INTO campaign_metrics_scale_verification(secao,funcao,duracao_ms,limite_ms,aprovado)
  VALUES('medicao','campaign_email_rollups',v_duration,1500,v_duration<1500);

  v_started := clock_timestamp();
  PERFORM public.account_campaign_reputation_counts_14d();
  v_duration := extract(epoch FROM clock_timestamp()-v_started)*1000;
  INSERT INTO campaign_metrics_scale_verification(secao,funcao,duracao_ms,limite_ms,aprovado)
  VALUES('medicao','account_campaign_reputation_counts_14d',v_duration,500,v_duration<500);
END;
$measure$;

-- Compare principal and reminder results for every campaign in this database.
-- With the current eight campaigns this yields the requested 16 rows.
INSERT INTO campaign_metrics_scale_verification(
  secao,campanha_id,lembrete,anterior,nova,iguais
)
WITH ids AS (
  SELECT coalesce(array_agg(id),'{}'::uuid[]) AS ids FROM public.campanha
), previous AS (
  SELECT p.*,m.lembrete
  FROM ids CROSS JOIN (VALUES(false),(true)) m(lembrete)
  CROSS JOIN LATERAL pg_temp.campaign_email_rollups_previous(ids.ids,m.lembrete) p
), current AS (
  SELECT n.*,m.lembrete
  FROM ids CROSS JOIN (VALUES(false),(true)) m(lembrete)
  CROSS JOIN LATERAL public.campaign_email_rollups(ids.ids,m.lembrete) n
)
SELECT 'comparacao',c.id,m.lembrete,
  coalesce(to_jsonb(p)-'campanha_id'-'lembrete','{}'::jsonb),
  coalesce(to_jsonb(n)-'campanha_id'-'lembrete','{}'::jsonb),
  coalesce(to_jsonb(p)-'campanha_id'-'lembrete','{}'::jsonb)
    = coalesce(to_jsonb(n)-'campanha_id'-'lembrete','{}'::jsonb)
FROM public.campanha c CROSS JOIN (VALUES(false),(true)) m(lembrete)
LEFT JOIN previous p ON p.campanha_id=c.id AND p.lembrete=m.lembrete
LEFT JOIN current n ON n.campanha_id=c.id AND n.lembrete=m.lembrete
ORDER BY c.id,m.lembrete;

-- now() is transaction-stable, so both JSON values use identical period bounds.
WITH compared AS MATERIALIZED (
  SELECT
    pg_temp.account_campaign_reputation_counts_14d_previous() AS anterior,
    public.account_campaign_reputation_counts_14d() AS nova
)
INSERT INTO campaign_metrics_scale_verification(secao,funcao,anterior,nova,iguais)
SELECT 'comparacao','account_campaign_reputation_counts_14d',
  anterior,nova,anterior=nova
FROM compared;

-- Refuse to commit changed metric values. Timing targets are reported in the
-- final rows for review; the timing recorded is a warm run after preflight.
DO $assert_equal_results$
BEGIN
  IF EXISTS (
    SELECT 1 FROM campaign_metrics_scale_verification
    WHERE secao='comparacao' AND iguais IS DISTINCT FROM true
  ) THEN
    RAISE EXCEPTION 'Migração interrompida: uma ou mais métricas mudaram.';
  END IF;
END;
$assert_equal_results$;

COMMIT;

-- This is the final statement so the SQL editor returns the complete report.
SELECT secao,funcao,duracao_ms,limite_ms,aprovado,campanha_id,lembrete,
  anterior,nova,iguais,metadados
FROM campaign_metrics_scale_verification
ORDER BY CASE secao WHEN 'medicao' THEN 0 ELSE 1 END,
  funcao,campanha_id,lembrete;
