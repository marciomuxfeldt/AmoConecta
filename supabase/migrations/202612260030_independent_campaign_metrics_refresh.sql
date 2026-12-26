-- Aplicar manualmente no banco de teste primeiro e, após revisão, no principal.
-- Não altera a fórmula, a atribuição de eventos nem os denominadores.
BEGIN;

-- Evita uma consulta por campanha no worker. O índice parcial cobre somente
-- destinatários de lembrete e não interfere na fila de envio.
CREATE INDEX IF NOT EXISTS destinatario_lembrete_campanha_idx
  ON public.destinatario (campanha_id)
  WHERE is_lembrete = true;

CREATE OR REPLACE FUNCTION public.campaign_reminder_campaign_ids(
  p_campaign_ids uuid[]
)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  SELECT DISTINCT d.campanha_id
  FROM public.destinatario AS d
  WHERE d.campanha_id = ANY(p_campaign_ids)
    AND d.is_lembrete = true;
$function$;

CREATE OR REPLACE FUNCTION public.campaign_reputation_counts(
  p_campanha_id uuid,
  p_desde timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  WITH cohort AS (
    SELECT d.id, d.resend_email_id, d.entregue_em
    FROM public.destinatario AS d
    WHERE d.campanha_id = p_campanha_id
      AND d.is_lembrete = false
      AND d.enviado_em IS NOT NULL
      AND (p_desde IS NULL OR d.enviado_em > p_desde)
  ),
  matched_events AS (
    SELECT d.id AS destinatario_id, e.tipo, e.bounce_permanente
    FROM cohort AS d
    JOIN public.evento_email AS e ON e.destinatario_id = d.id
    WHERE e.tipo IN ('email.bounced', 'email.complained')

    UNION ALL

    SELECT d.id AS destinatario_id, e.tipo, e.bounce_permanente
    FROM cohort AS d
    JOIN public.evento_email AS e
      ON e.resend_email_id = d.resend_email_id
    WHERE d.resend_email_id IS NOT NULL
      AND e.resend_email_id IS NOT NULL
      AND e.tipo IN ('email.bounced', 'email.complained')
  ),
  event_flags AS (
    SELECT
      destinatario_id,
      bool_or(tipo = 'email.bounced' AND bounce_permanente = true)
        AS bounce_permanente,
      bool_or(tipo = 'email.complained') AS reclamacao
    FROM matched_events
    GROUP BY destinatario_id
  )
  SELECT jsonb_build_object(
    'enviados', count(*),
    'entregues', count(*) FILTER (WHERE d.entregue_em IS NOT NULL),
    'bounces_permanentes', count(*) FILTER (
      WHERE coalesce(f.bounce_permanente, false)
    ),
    'reclamacoes', count(*) FILTER (
      WHERE coalesce(f.reclamacao, false)
    )
  )
  FROM cohort AS d
  LEFT JOIN event_flags AS f ON f.destinatario_id = d.id;
$function$;

CREATE OR REPLACE FUNCTION public.account_campaign_reputation_counts_14d()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  WITH bounds AS (
    SELECT now() - interval '14 days' AS periodo_inicio, now() AS periodo_fim
  ),
  cohort AS (
    SELECT d.id, d.resend_email_id, d.entregue_em
    FROM public.destinatario AS d
    CROSS JOIN bounds AS b
    WHERE d.enviado_em >= b.periodo_inicio
      AND d.enviado_em < b.periodo_fim
  ),
  matched_events AS (
    SELECT d.id AS destinatario_id, e.tipo, e.bounce_permanente
    FROM cohort AS d
    JOIN public.evento_email AS e ON e.destinatario_id = d.id
    WHERE e.tipo IN ('email.bounced', 'email.complained')

    UNION ALL

    SELECT d.id AS destinatario_id, e.tipo, e.bounce_permanente
    FROM cohort AS d
    JOIN public.evento_email AS e
      ON e.resend_email_id = d.resend_email_id
    WHERE d.resend_email_id IS NOT NULL
      AND e.resend_email_id IS NOT NULL
      AND e.tipo IN ('email.bounced', 'email.complained')
  ),
  event_flags AS (
    SELECT
      destinatario_id,
      bool_or(tipo = 'email.bounced' AND bounce_permanente = true)
        AS bounce_permanente,
      bool_or(tipo = 'email.complained') AS reclamacao
    FROM matched_events
    GROUP BY destinatario_id
  ),
  totals AS (
    SELECT
      count(*)::integer AS total_enviado,
      count(*) FILTER (WHERE d.entregue_em IS NOT NULL)::integer
        AS total_entregue,
      count(*) FILTER (WHERE coalesce(f.bounce_permanente, false))::integer
        AS bounces_permanentes,
      count(*) FILTER (WHERE coalesce(f.reclamacao, false))::integer
        AS reclamacoes
    FROM cohort AS d
    LEFT JOIN event_flags AS f ON f.destinatario_id = d.id
  )
  SELECT jsonb_build_object(
    'periodo_inicio', b.periodo_inicio,
    'periodo_fim', b.periodo_fim,
    'total_enviado', t.total_enviado,
    'total_entregue', t.total_entregue,
    'bounces_permanentes', t.bounces_permanentes,
    'reclamacoes', t.reclamacoes
  )
  FROM bounds AS b
  CROSS JOIN totals AS t;
$function$;

REVOKE ALL ON FUNCTION public.campaign_reminder_campaign_ids(uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campaign_reminder_campaign_ids(uuid[])
  TO service_role;

REVOKE ALL ON FUNCTION public.campaign_reputation_counts(uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campaign_reputation_counts(uuid, timestamptz)
  TO service_role;

REVOKE ALL ON FUNCTION public.account_campaign_reputation_counts_14d()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_campaign_reputation_counts_14d()
  TO service_role;

COMMIT;
