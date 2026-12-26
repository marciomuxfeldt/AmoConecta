import { supabaseAdminClient } from "./supabase";
import { logger } from "./logger";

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
  | {
      status: "refreshed";
      campaigns: number;
      rollupsPersisted: number;
      reputationPersisted: boolean;
      failures: number;
    }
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

function errorContext(error: unknown): { errorName: string; errorCode: string | null } {
  const record = error && typeof error === "object"
    ? error as Record<string, unknown>
    : {};
  return {
    errorName: error instanceof Error ? error.name : "UnknownError",
    errorCode: typeof record.code === "string" ? record.code : null,
  };
}

async function withRefreshDeadline<T>(
  deadlineAt: number,
  operation: (signal: AbortSignal) => PromiseLike<T> | Promise<T>,
): Promise<T> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    throw new Error("O orçamento de atualização das métricas terminou.");
  }

  const signal = AbortSignal.timeout(remaining);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error("O orçamento de atualização das métricas terminou.")),
      remaining,
    );
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(signal)),
      timeout,
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function logMetricFailure(
  metric: string,
  context: Record<string, unknown>,
  startedAt: number,
  error: unknown,
): void {
  logger.warn(
    {
      metric,
      ...context,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...errorContext(error),
    },
    "AmoConecta campaign metric calculation or persistence failed",
  );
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

  const refreshDeadlineAt = Date.now() + Math.min(
    CAMPAIGN_METRICS_REFRESH_BUDGET_MS,
    initialRemaining - CAMPAIGN_METRICS_REFRESH_HEADROOM_MS,
  );
  const [campaignResult, rollupCacheResult, reputationCacheResult] =
    await Promise.all([
      withRefreshDeadline(refreshDeadlineAt, (signal) =>
        client.from("campanha").select("id,status").abortSignal(signal)),
      withRefreshDeadline(refreshDeadlineAt, (signal) =>
        client.from("campaign_email_rollup_cache")
          .select("campanha_id,is_lembrete,calculado_em")
          .abortSignal(signal)),
      withRefreshDeadline(refreshDeadlineAt, (signal) =>
        client.from("account_campaign_reputation_cache")
          .select("calculado_em")
          .eq("id", 1)
          .abortSignal(signal)
          .maybeSingle()),
    ]);

  if (campaignResult.error) throw campaignResult.error;
  if (rollupCacheResult.error) throw rollupCacheResult.error;
  if (reputationCacheResult.error) throw reputationCacheResult.error;

  const campaigns = (campaignResult.data ?? []) as CacheCampaignRow[];
  const cachedRollups = (rollupCacheResult.data ?? []) as CacheTimestampRow[];
  const rollupCache = getRollupCache(cachedRollups);
  const now = Date.now();
  const refreshIntervals = new Map(campaigns.map((campaign) => {
    const refreshIntervalMs = TERMINAL_CAMPAIGN_STATUSES.has(campaign.status)
      ? CAMPAIGN_METRICS_COMPLETED_ROLLUP_REFRESH_INTERVAL_MS
      : CAMPAIGN_METRICS_NON_TERMINAL_ROLLUP_REFRESH_INTERVAL_MS;
    return [campaign.id, refreshIntervalMs] as const;
  }));
  const campaignsToRefresh = campaigns.filter((campaign) =>
    [false, true].some((isReminder) =>
      !isFresh(
        rollupCache.get(`${campaign.id}:${isReminder}`),
        now,
        refreshIntervals.get(campaign.id)!,
      ),
    ),
  );
  const reputationFresh = isFresh(
    reputationCacheResult.data?.calculado_em,
    now,
    CAMPAIGN_METRICS_REPUTATION_REFRESH_INTERVAL_MS,
  );
  if (campaignsToRefresh.length === 0 && reputationFresh) {
    return { status: "skipped", reason: "minimum_interval" };
  }

  let rollupsPersisted = 0;
  let failures = 0;
  const reminderCampaignIds = new Set<string>();
  const reminderCampaignsToCheck = campaignsToRefresh
    .filter(({ id }) =>
      !isFresh(
        rollupCache.get(`${id}:true`),
        now,
        refreshIntervals.get(id)!,
      ),
    )
    .map(({ id }) => id);
  let reminderLookupFailed = false;
  if (reminderCampaignsToCheck.length > 0) {
    const startedAt = Date.now();
    try {
      const { data, error } = await withRefreshDeadline(
        refreshDeadlineAt,
        (signal) => client.rpc("campaign_reminder_campaign_ids", {
          p_campaign_ids: reminderCampaignsToCheck,
        }).abortSignal(signal),
      );
      if (error) throw error;
      for (const campaignId of (data ?? []) as string[]) {
        if (!reminderCampaignsToCheck.includes(campaignId)) {
          throw new Error("A consulta de lembretes retornou uma campanha fora da lista atual.");
        }
        reminderCampaignIds.add(campaignId);
      }
    } catch (error) {
      reminderLookupFailed = true;
      failures += 1;
      logMetricFailure(
        "campaign_reminder_campaign_ids",
        { campaigns: reminderCampaignsToCheck.length },
        startedAt,
        error,
      );
    }
  }

  const refreshRollup = async (
    campaignId: string,
    isReminder: boolean,
  ): Promise<void> => {
    const startedAt = Date.now();
    try {
      let rollup = emptyRollup(campaignId);
      if (!isReminder || reminderCampaignIds.has(campaignId)) {
        const { data, error } = await withRefreshDeadline(
          refreshDeadlineAt,
          (signal) => client.rpc("campaign_email_rollups", {
            p_campaign_ids: [campaignId],
            p_is_reminder: isReminder,
          }).abortSignal(signal),
        );
        if (error) throw error;
        const rows = (data ?? []) as CampaignEmailRollup[];
        if (rows.some((row) => row.campanha_id !== campaignId)) {
          throw new Error("O rollup retornou uma campanha fora da lista atual.");
        }
        rollup = rows[0] ?? rollup;
      }

      const calculatedAt = new Date().toISOString();
      const { error } = await withRefreshDeadline(
        refreshDeadlineAt,
        (signal) => client.rpc("persist_campaign_metrics_cache", {
          p_rollups: [{
            ...rollup,
            campanha_id: campaignId,
            is_lembrete: isReminder,
            calculado_em: calculatedAt,
          }],
          p_reputation: {},
          p_update_reputation: false,
          p_calculated_at: calculatedAt,
        }).abortSignal(signal),
      );
      if (error) throw error;
      rollupsPersisted += 1;
      logger.info(
        {
          campaignId,
          isReminder,
          durationMs: Math.max(0, Date.now() - startedAt),
        },
        "AmoConecta campaign metric persisted",
      );
    } catch (error) {
      failures += 1;
      logMetricFailure(
        "campaign_email_rollups",
        { campaignId, isReminder },
        startedAt,
        error,
      );
    }
  };

  for (const campaign of campaignsToRefresh) {
    if (Date.now() >= refreshDeadlineAt) break;
    const refreshIntervalMs = refreshIntervals.get(campaign.id)!;
    if (!isFresh(rollupCache.get(`${campaign.id}:false`), now, refreshIntervalMs)) {
      await refreshRollup(campaign.id, false);
    }
    if (Date.now() >= refreshDeadlineAt) break;
    if (
      !reminderLookupFailed &&
      !isFresh(rollupCache.get(`${campaign.id}:true`), now, refreshIntervalMs)
    ) {
      await refreshRollup(campaign.id, true);
    }
  }

  let reputationPersisted = false;
  if (!reputationFresh && Date.now() < refreshDeadlineAt) {
    const startedAt = Date.now();
    try {
      const { data, error } = await withRefreshDeadline(
        refreshDeadlineAt,
        (signal) => client.rpc("account_campaign_reputation_counts_14d")
          .abortSignal(signal),
      );
      if (error) throw error;
      if (!isRecord(data)) {
        throw new Error("A métrica consolidada de reputação retornou um valor inválido.");
      }
      const calculatedAt = new Date().toISOString();
      const { error: persistenceError } = await withRefreshDeadline(
        refreshDeadlineAt,
        (signal) => client.rpc("persist_campaign_metrics_cache", {
          p_rollups: [],
          p_reputation: data,
          p_update_reputation: true,
          p_calculated_at: calculatedAt,
        }).abortSignal(signal),
      );
      if (persistenceError) throw persistenceError;
      reputationPersisted = true;
      logger.info(
        { durationMs: Math.max(0, Date.now() - startedAt) },
        "AmoConecta account reputation metric persisted",
      );
    } catch (error) {
      failures += 1;
      logMetricFailure("account_campaign_reputation_counts_14d", {}, startedAt, error);
    }
  }

  return {
    status: "refreshed",
    campaigns: campaignsToRefresh.length,
    rollupsPersisted,
    reputationPersisted,
    failures,
  };
}
