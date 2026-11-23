import { supabaseAdminClient } from "./supabase";

export const CAMPAIGN_METRICS_REPUTATION_REFRESH_INTERVAL_MS = 3 * 60_000;
export const CAMPAIGN_METRICS_NON_TERMINAL_ROLLUP_REFRESH_INTERVAL_MS = 10 * 60_000;
export const CAMPAIGN_METRICS_COMPLETED_ROLLUP_REFRESH_INTERVAL_MS = 6 * 60 * 60_000;
export const CAMPAIGN_WORKER_CYCLE_BUDGET_MS = 60_000;
export const CAMPAIGN_METRICS_REFRESH_BUDGET_MS = 45_000;
export const CAMPAIGN_METRICS_REFRESH_HEADROOM_MS = 5_000;

const TERMINAL_CAMPAIGN_STATUSES: ReadonlySet<string> = new Set([
  "concluida",
  "cancelada",
]);

type CampaignEmailRollup = {
  campanha_id: string;
  destinatarios: number;
  enviados: number;
  entregues: number;
  aberturas: number;
  cliques: number;
  bounces: number;
  bouncesPermanentes: number;
  bouncesTemporarios: number;
  bouncesIndeterminados: number;
  reclamacoes: number;
  descadastros: number;
};

type CacheCampaignRow = {
  id: string;
  status: string;
};

type CacheTimestampRow = {
  campanha_id: string;
  is_lembrete: boolean;
  calculado_em: string;
};

type CacheRefreshResult =
  | { status: "refreshed"; campaigns: number }
  | { status: "skipped"; reason: "cycle_budget" | "minimum_interval" };

const emptyRollup = (campanhaId: string): CampaignEmailRollup => ({
  campanha_id: campanhaId,
  destinatarios: 0,
  enviados: 0,
  entregues: 0,
  aberturas: 0,
  cliques: 0,
  bounces: 0,
  bouncesPermanentes: 0,
  bouncesTemporarios: 0,
  bouncesIndeterminados: 0,
  reclamacoes: 0,
  descadastros: 0,
});

function isFresh(
  calculadoEm: unknown,
  now: number,
  refreshIntervalMs: number,
): calculadoEm is string {
  if (typeof calculadoEm !== "string") return false;
  const calculatedAt = Date.parse(calculadoEm);
  const age = now - calculatedAt;
  return Number.isFinite(calculatedAt) && age >= 0 &&
    age < refreshIntervalMs;
}

function getRollupCache(
  cachedRows: CacheTimestampRow[],
): Map<string, string> {
  return new Map(
    cachedRows.map((row) => [
      `${row.campanha_id}:${row.is_lembrete}`,
      row.calculado_em,
    ]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function refreshCampaignMetricsCache(
  cycleStartedAt: number,
  client = supabaseAdminClient(),
): Promise<CacheRefreshResult> {
  const initialRemaining = CAMPAIGN_WORKER_CYCLE_BUDGET_MS -
    (Date.now() - cycleStartedAt);
  const minimumStartHeadroom =
    CAMPAIGN_METRICS_REFRESH_BUDGET_MS +
    CAMPAIGN_METRICS_REFRESH_HEADROOM_MS;
  if (initialRemaining <= minimumStartHeadroom) {
    return { status: "skipped", reason: "cycle_budget" };
  }

  const signal = AbortSignal.timeout(
    Math.min(
      CAMPAIGN_METRICS_REFRESH_BUDGET_MS,
      initialRemaining - CAMPAIGN_METRICS_REFRESH_HEADROOM_MS,
    ),
  );
  const [campaignResult, rollupCacheResult, reputationCacheResult] =
    await Promise.all([
      client.from("campanha").select("id,status").abortSignal(signal),
      client.from("campaign_email_rollup_cache")
        .select("campanha_id,is_lembrete,calculado_em")
        .abortSignal(signal),
      client.from("account_campaign_reputation_cache")
        .select("calculado_em")
        .eq("id", 1)
        .abortSignal(signal)
        .maybeSingle(),
    ]);

  if (campaignResult.error) throw campaignResult.error;
  if (rollupCacheResult.error) throw rollupCacheResult.error;
  if (reputationCacheResult.error) throw reputationCacheResult.error;

  const campaigns = (campaignResult.data ?? []) as CacheCampaignRow[];
  const cachedRollups = (rollupCacheResult.data ?? []) as CacheTimestampRow[];
  const rollupCache = getRollupCache(cachedRollups);
  const now = Date.now();
  const campaignsToRefresh = campaigns.filter((campaign) => {
    const refreshIntervalMs = TERMINAL_CAMPAIGN_STATUSES.has(campaign.status)
      ? CAMPAIGN_METRICS_COMPLETED_ROLLUP_REFRESH_INTERVAL_MS
      : CAMPAIGN_METRICS_NON_TERMINAL_ROLLUP_REFRESH_INTERVAL_MS;
    return [false, true].some((isReminder) =>
      !isFresh(
        rollupCache.get(`${campaign.id}:${isReminder}`),
        now,
        refreshIntervalMs,
      ),
    );
  });
  const reputationFresh = isFresh(
    reputationCacheResult.data?.calculado_em,
    now,
    CAMPAIGN_METRICS_REPUTATION_REFRESH_INTERVAL_MS,
  );
  if (campaignsToRefresh.length === 0 && reputationFresh) {
    return { status: "skipped", reason: "minimum_interval" };
  }

  const campaignIds = campaignsToRefresh.map((campaign) => campaign.id);
  const campaignIdsSet = new Set(campaignIds);
  const reminderChecks = await Promise.all(
    campaignIds.map(async (campaignId) => {
      const { data, error } = await client
        .from("destinatario")
        .select("id")
        .eq("campanha_id", campaignId)
        .eq("is_lembrete", true)
        .limit(1)
        .abortSignal(signal)
        .maybeSingle();
      if (error) throw error;
      return data ? campaignId : null;
    }),
  );
  const reminderCampaignIds = reminderChecks.filter(
    (campaignId): campaignId is string => campaignId !== null,
  );

  const rollups = new Map<string, CampaignEmailRollup>();
  if (campaignIds.length > 0) {
    const { data, error } = await client.rpc("campaign_email_rollups", {
      p_campaign_ids: campaignIds,
      p_is_reminder: false,
    }).abortSignal(signal);
    if (error) throw error;
    for (const row of (data ?? []) as CampaignEmailRollup[]) {
      if (!campaignIdsSet.has(row.campanha_id)) {
        throw new Error("O rollup retornou uma campanha fora da lista atual.");
      }
      rollups.set(`${row.campanha_id}:false`, row);
    }
  }

  if (reminderCampaignIds.length > 0) {
    const { data, error } = await client.rpc("campaign_email_rollups", {
      p_campaign_ids: reminderCampaignIds,
      p_is_reminder: true,
    }).abortSignal(signal);
    if (error) throw error;
    for (const row of (data ?? []) as CampaignEmailRollup[]) {
      if (!reminderCampaignIds.includes(row.campanha_id)) {
        throw new Error("O rollup de lembretes retornou uma campanha fora da lista.");
      }
      rollups.set(`${row.campanha_id}:true`, row);
    }
  }

  let reputation: Record<string, unknown> | null = null;
  if (!reputationFresh) {
    const { data, error } = await client
      .rpc("account_campaign_reputation_counts_14d")
      .abortSignal(signal);
    if (error) throw error;
    if (!isRecord(data)) {
      throw new Error("A métrica consolidada de reputação retornou um valor inválido.");
    }
    reputation = data;
  }

  const calculatedAt = new Date().toISOString();
  const rollupRows = campaignsToRefresh.flatMap(({ id: campaignId }) =>
    [false, true].map((isReminder) => ({
      ...(rollups.get(`${campaignId}:${isReminder}`) ??
        emptyRollup(campaignId)),
      campanha_id: campaignId,
      is_lembrete: isReminder,
      calculado_em: calculatedAt,
    })),
  );

  const { error: persistenceError } = await client
    .rpc("persist_campaign_metrics_cache", {
      p_rollups: rollupRows,
      p_reputation: reputation ?? {},
      p_update_reputation: reputation !== null,
      p_calculated_at: calculatedAt,
    })
    .abortSignal(signal);
  if (persistenceError) throw persistenceError;

  return { status: "refreshed", campaigns: campaignsToRefresh.length };
}
