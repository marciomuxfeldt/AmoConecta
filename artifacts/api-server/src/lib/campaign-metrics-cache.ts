import { supabaseAdminClient } from "./supabase";

export const CAMPAIGN_METRICS_MIN_REFRESH_INTERVAL_MS = 3 * 60_000;
export const CAMPAIGN_WORKER_CYCLE_BUDGET_MS = 60_000;
export const CAMPAIGN_METRICS_REFRESH_BUDGET_MS = 30_000;
export const CAMPAIGN_METRICS_REFRESH_HEADROOM_MS = 5_000;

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

function isFresh(calculadoEm: unknown, now: number): calculadoEm is string {
  if (typeof calculadoEm !== "string") return false;
  const calculatedAt = Date.parse(calculadoEm);
  const age = now - calculatedAt;
  return Number.isFinite(calculatedAt) && age >= 0 &&
    age < CAMPAIGN_METRICS_MIN_REFRESH_INTERVAL_MS;
}

function cacheIsCompleteAndFresh(
  campaignIds: string[],
  cachedRows: CacheTimestampRow[],
  now: number,
): boolean {
  const expectedCount = campaignIds.length * 2;
  if (cachedRows.length !== expectedCount) return false;

  const cache = new Map(
    cachedRows.map((row) => [
      `${row.campanha_id}:${row.is_lembrete}`,
      row.calculado_em,
    ]),
  );
  if (cache.size !== expectedCount) return false;

  return campaignIds.every((campaignId) =>
    [false, true].every((isReminder) =>
      isFresh(cache.get(`${campaignId}:${isReminder}`), now),
    ),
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
      client.from("campanha").select("id").abortSignal(signal),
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

  const campaignIds = ((campaignResult.data ?? []) as CacheCampaignRow[])
    .map((row) => row.id);
  const cachedRollups = (rollupCacheResult.data ?? []) as CacheTimestampRow[];
  const now = Date.now();
  const rollupsFresh = cacheIsCompleteAndFresh(campaignIds, cachedRollups, now);
  const reputationFresh = isFresh(
    reputationCacheResult.data?.calculado_em,
    now,
  );
  if (rollupsFresh && reputationFresh) {
    return { status: "skipped", reason: "minimum_interval" };
  }

  const remaining = CAMPAIGN_WORKER_CYCLE_BUDGET_MS -
    (Date.now() - cycleStartedAt);
  if (remaining <= minimumStartHeadroom) {
    return { status: "skipped", reason: "cycle_budget" };
  }
  const refreshSignal = AbortSignal.timeout(
    Math.min(
      CAMPAIGN_METRICS_REFRESH_BUDGET_MS,
      remaining - CAMPAIGN_METRICS_REFRESH_HEADROOM_MS,
    ),
  );

  const campaignIdsSet = new Set(campaignIds);
  const rollups = new Map<string, CampaignEmailRollup>();
  for (const isReminder of [false, true]) {
    if (campaignIds.length === 0) break;
    const { data, error } = await client.rpc("campaign_email_rollups", {
      p_campaign_ids: campaignIds,
      p_is_reminder: isReminder,
    }).abortSignal(refreshSignal);
    if (error) throw error;
    for (const row of (data ?? []) as CampaignEmailRollup[]) {
      if (!campaignIdsSet.has(row.campanha_id)) {
        throw new Error("O rollup retornou uma campanha fora da lista atual.");
      }
      rollups.set(`${row.campanha_id}:${isReminder}`, row);
    }
  }

  const { data: reputation, error: reputationError } = await client
    .rpc("account_campaign_reputation_counts_14d")
    .abortSignal(refreshSignal);
  if (reputationError) throw reputationError;
  if (!isRecord(reputation)) {
    throw new Error("A métrica consolidada de reputação retornou um valor inválido.");
  }

  const calculatedAt = new Date().toISOString();
  const rollupRows = campaignIds.flatMap((campaignId) =>
    [false, true].map((isReminder) => ({
      ...(rollups.get(`${campaignId}:${isReminder}`) ??
        emptyRollup(campaignId)),
      campanha_id: campaignId,
      is_lembrete: isReminder,
      calculado_em: calculatedAt,
    })),
  );

  if (rollupRows.length > 0) {
    const { error } = await client
      .from("campaign_email_rollup_cache")
      .upsert(rollupRows, { onConflict: "campanha_id,is_lembrete" })
      .abortSignal(refreshSignal);
    if (error) throw error;
  }

  const { error: accountUpsertError } = await client
    .from("account_campaign_reputation_cache")
    .upsert(
      { id: 1, metricas: reputation, calculado_em: calculatedAt },
      { onConflict: "id" },
    )
    .abortSignal(refreshSignal);
  if (accountUpsertError) throw accountUpsertError;

  return { status: "refreshed", campaigns: campaignIds.length };
}
