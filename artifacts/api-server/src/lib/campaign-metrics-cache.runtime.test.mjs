import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { rm } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.join(
  testDirectory,
  ".campaign-metrics-cache-runtime.bundle.mjs",
);

await build({
  entryPoints: [path.join(testDirectory, "campaign-metrics-cache.ts")],
  outfile: bundlePath,
  bundle: true,
  format: "esm",
  platform: "node",
  packages: "external",
  logLevel: "silent",
});
const { refreshCampaignMetricsCache } = await import(
  pathToFileURL(bundlePath).href
);

after(async () => {
  await rm(bundlePath, { force: true });
});

const campaignId = "00000000-0000-0000-0000-000000000101";

function createClient({
  campaigns = [{ id: campaignId, status: "enviando" }],
  rollupCache = [],
  reputationCache = null,
  reminderRecipients = [],
  rollups = { false: [], true: [] },
  reputation = { total_enviado: 12, total_entregue: 11 },
  rpcErrorAt = null,
} = {}) {
  const calls = { rpc: [], persistence: [], tableWrites: [], reads: [] };
  const tableData = {
    campanha: campaigns,
    destinatario: reminderRecipients,
    campaign_email_rollup_cache: rollupCache,
    account_campaign_reputation_cache: reputationCache,
  };

  function resultFor(table, state) {
    if (state.operation === "upsert") {
      calls.tableWrites.push({
        table,
        rows: state.rows,
        options: state.options,
      });
      return { data: null, error: null };
    }
    calls.reads.push({ table, filters: state.filters });
    let data = tableData[table];
    if (Array.isArray(data)) {
      data = data.filter((row) =>
        Object.entries(state.filters).every(([column, value]) =>
          row[column] === value,
        ),
      );
      if (state.limit != null) data = data.slice(0, state.limit);
    }
    if (table === "account_campaign_reputation_cache" && state.single) {
      data = data ?? null;
    } else if (state.single && Array.isArray(data)) {
      data = data[0] ?? null;
    }
    return { data, error: null };
  }

  const client = {
    from(table) {
      const state = {
        operation: "select",
        filters: {},
        single: false,
        limit: null,
      };
      const builder = {
        select() {
          return builder;
        },
        eq(column, value) {
          state.filters[column] = value;
          return builder;
        },
        maybeSingle() {
          state.single = true;
          return builder;
        },
        limit(value) {
          state.limit = value;
          return builder;
        },
        upsert(rows, options) {
          state.operation = "upsert";
          state.rows = rows;
          state.options = options;
          return builder;
        },
        abortSignal(signal) {
          assert.ok(signal instanceof AbortSignal);
          return builder;
        },
        then(resolve, reject) {
          return Promise.resolve(resultFor(table, state)).then(resolve, reject);
        },
      };
      return builder;
    },
    rpc(name, args) {
      const state = { operation: "rpc", name, args };
      calls.rpc.push(state);
      if (name === "persist_campaign_metrics_cache") {
        calls.persistence.push(args);
      }
      const builder = {
        abortSignal(signal) {
          assert.ok(signal instanceof AbortSignal);
          return builder;
        },
        then(resolve, reject) {
          let result = null;
          if (name === "campaign_email_rollups") {
            result = rollups[String(args.p_is_reminder)];
          } else if (name === "account_campaign_reputation_counts_14d") {
            result = reputation;
          }
          const errorKey = name === "campaign_email_rollups"
            ? `${name}:${String(args.p_is_reminder)}`
            : name;
          const error = rpcErrorAt === errorKey
            ? new Error("simulated metric RPC failure")
            : null;
          return Promise.resolve({ data: result, error }).then(resolve, reject);
        },
      };
      return builder;
    },
  };

  return { client, calls };
}

test("skips the cache step when the one-minute worker cycle lacks headroom", async () => {
  const { client, calls } = createClient();
  const result = await refreshCampaignMetricsCache(Date.now() - 31_000, client);

  assert.deepEqual(result, { status: "skipped", reason: "cycle_budget" });
  assert.equal(calls.reads.length, 0);
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.persistence.length, 0);
});

test("requires the 45-second refresh budget plus five seconds of headroom", async () => {
  const { client, calls } = createClient();
  const result = await refreshCampaignMetricsCache(Date.now() - 10_000, client);

  assert.deepEqual(result, { status: "skipped", reason: "cycle_budget" });
  assert.equal(calls.reads.length, 0);
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.persistence.length, 0);
});

test("skips calculation while campaign and reputation caches are fresh", async () => {
  const calculadoEm = new Date().toISOString();
  const { client, calls } = createClient({
    rollupCache: [
      { campanha_id: campaignId, is_lembrete: false, calculado_em: calculadoEm },
      { campanha_id: campaignId, is_lembrete: true, calculado_em: calculadoEm },
    ],
    reputationCache: { calculado_em: calculadoEm },
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "skipped", reason: "minimum_interval" });
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.persistence.length, 0);
});

test("keeps completed campaigns cached until their six-hour refresh is due", async () => {
  const completedAt = new Date(Date.now() - (6 * 60 - 1) * 60_000).toISOString();
  const freshReputation = { calculado_em: new Date().toISOString() };
  const { client, calls } = createClient({
    campaigns: [{ id: campaignId, status: "concluida" }],
    rollupCache: [
      { campanha_id: campaignId, is_lembrete: false, calculado_em: completedAt },
      { campanha_id: campaignId, is_lembrete: true, calculado_em: completedAt },
    ],
    reputationCache: freshReputation,
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "skipped", reason: "minimum_interval" });
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.persistence.length, 0);
});

test("refreshes only non-terminal campaigns after ten minutes", async () => {
  const activeCampaignId = campaignId;
  const completedCampaignId = "00000000-0000-0000-0000-000000000102";
  const canceledCampaignId = "00000000-0000-0000-0000-000000000103";
  const staleActive = new Date(Date.now() - 11 * 60_000).toISOString();
  const staleTerminal = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
  const freshReputation = { calculado_em: new Date().toISOString() };
  const rollup = {
    campanha_id: activeCampaignId,
    destinatarios: 10,
    enviados: 8,
    entregues: 7,
    aberturas: 5,
    cliques: 2,
    bounces: 1,
    bouncesPermanentes: 1,
    bouncesTemporarios: 0,
    bouncesIndeterminados: 0,
    reclamacoes: 0,
    descadastros: 0,
  };
  const { client, calls } = createClient({
    campaigns: [
      { id: activeCampaignId, status: "enviando" },
      { id: completedCampaignId, status: "concluida" },
      { id: canceledCampaignId, status: "cancelada" },
    ],
    rollupCache: [
      { campanha_id: activeCampaignId, is_lembrete: false, calculado_em: staleActive },
      { campanha_id: activeCampaignId, is_lembrete: true, calculado_em: staleActive },
      { campanha_id: completedCampaignId, is_lembrete: false, calculado_em: staleTerminal },
      { campanha_id: completedCampaignId, is_lembrete: true, calculado_em: staleTerminal },
      { campanha_id: canceledCampaignId, is_lembrete: false, calculado_em: staleTerminal },
      { campanha_id: canceledCampaignId, is_lembrete: true, calculado_em: staleTerminal },
    ],
    reputationCache: freshReputation,
    rollups: { false: [rollup], true: [] },
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "refreshed", campaigns: 1 });
  assert.deepEqual(
    calls.rpc.filter(({ name }) => name === "campaign_email_rollups")
      .map(({ args }) => [args.p_campaign_ids, args.p_is_reminder]),
    [[[activeCampaignId], false]],
  );
  assert.equal(calls.persistence.length, 1);
  assert.equal(calls.persistence[0].p_update_reputation, false);
  assert.deepEqual(calls.persistence[0].p_reputation, {});
  const [main, reminder] = calls.persistence[0].p_rollups;
  assert.equal(main.is_lembrete, false);
  assert.equal(main.enviados, 8);
  assert.equal(reminder.is_lembrete, true);
  assert.equal(reminder.enviados, 0);
  assert.equal(main.calculado_em, reminder.calculado_em);
  assert.ok(calls.reads.some(({ table }) => table === "destinatario"));
  assert.equal(calls.tableWrites.length, 0);
});

test("refreshes concluded and canceled campaigns after six hours", async () => {
  const canceledCampaignId = "00000000-0000-0000-0000-000000000103";
  const stale = new Date(Date.now() - (6 * 60 + 1) * 60_000).toISOString();
  const { client, calls } = createClient({
    campaigns: [
      { id: campaignId, status: "concluida" },
      { id: canceledCampaignId, status: "cancelada" },
    ],
    rollupCache: [
      { campanha_id: campaignId, is_lembrete: false, calculado_em: stale },
      { campanha_id: campaignId, is_lembrete: true, calculado_em: stale },
      { campanha_id: canceledCampaignId, is_lembrete: false, calculado_em: stale },
      { campanha_id: canceledCampaignId, is_lembrete: true, calculado_em: stale },
    ],
    reputationCache: { calculado_em: new Date().toISOString() },
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "refreshed", campaigns: 2 });
  assert.deepEqual(
    calls.rpc.filter(({ name }) => name === "campaign_email_rollups")
      .map(({ args }) => [args.p_campaign_ids, args.p_is_reminder]),
    [[[campaignId, canceledCampaignId], false]],
  );
  assert.equal(calls.persistence.length, 1);
  assert.equal(calls.persistence[0].p_rollups.length, 4);
});

test("skips reminder rollups for campaigns with no reminder recipients", async () => {
  const secondCampaignId = "00000000-0000-0000-0000-000000000102";
  const reminderMetrics = {
    campanha_id: secondCampaignId,
    destinatarios: 4,
    enviados: 3,
    entregues: 3,
    aberturas: 0,
    cliques: 0,
    bounces: 0,
    bouncesPermanentes: 0,
    bouncesTemporarios: 0,
    bouncesIndeterminados: 0,
    reclamacoes: 0,
    descadastros: 0,
  };
  const { client, calls } = createClient({
    campaigns: [
      { id: campaignId, status: "enviando" },
      { id: secondCampaignId, status: "enviando" },
    ],
    reminderRecipients: [
      { id: "recipient-reminder", campanha_id: secondCampaignId, is_lembrete: true },
    ],
    rollups: { false: [], true: [reminderMetrics] },
    reputationCache: { calculado_em: new Date().toISOString() },
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "refreshed", campaigns: 2 });
  assert.deepEqual(
    calls.rpc.filter(({ name }) => name === "campaign_email_rollups")
      .map(({ args }) => [args.p_campaign_ids, args.p_is_reminder]),
    [
      [[campaignId, secondCampaignId], false],
      [[secondCampaignId], true],
    ],
  );
  const rows = calls.persistence[0].p_rollups;
  assert.equal(rows.length, 4);
  assert.equal(
    rows.find((row) => row.campanha_id === campaignId && row.is_lembrete).enviados,
    0,
  );
  assert.equal(
    rows.find((row) => row.campanha_id === secondCampaignId && row.is_lembrete).enviados,
    3,
  );
});

test("refreshes reputation on its own three-minute cadence", async () => {
  const fresh = new Date(Date.now() - 5 * 60_000).toISOString();
  const staleReputation = { calculado_em: new Date(Date.now() - 4 * 60_000).toISOString() };
  const { client, calls } = createClient({
    campaigns: [{ id: campaignId, status: "enviando" }],
    rollupCache: [
      { campanha_id: campaignId, is_lembrete: false, calculado_em: fresh },
      { campanha_id: campaignId, is_lembrete: true, calculado_em: fresh },
    ],
    reputationCache: staleReputation,
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "refreshed", campaigns: 0 });
  assert.deepEqual(calls.rpc.map(({ name }) => name), [
    "account_campaign_reputation_counts_14d",
    "persist_campaign_metrics_cache",
  ]);
  assert.deepEqual(calls.persistence[0].p_rollups, []);
  assert.equal(calls.persistence[0].p_update_reputation, true);
  assert.equal(calls.tableWrites.length, 0);
});

test("does not persist partial results when one live rollup call fails", async () => {
  const { client, calls } = createClient({
    rpcErrorAt: "campaign_email_rollups:false",
    rollups: { false: [{ campanha_id: campaignId, enviados: 1 }], true: [] },
  });

  await assert.rejects(
    refreshCampaignMetricsCache(Date.now(), client),
    /simulated metric RPC failure/u,
  );
  assert.equal(calls.persistence.length, 0);
  assert.equal(calls.tableWrites.length, 0);
});

test("does not persist completed rollups when the later reputation calculation fails", async () => {
  const { client, calls } = createClient({
    rpcErrorAt: "account_campaign_reputation_counts_14d",
    rollups: { false: [{ campanha_id: campaignId, enviados: 1 }], true: [] },
  });

  await assert.rejects(
    refreshCampaignMetricsCache(Date.now(), client),
    /simulated metric RPC failure/u,
  );
  assert.deepEqual(
    calls.rpc.filter(({ name }) => name === "campaign_email_rollups")
      .map(({ args }) => args.p_is_reminder),
    [false],
  );
  assert.equal(calls.persistence.length, 0);
  assert.equal(calls.tableWrites.length, 0);
});

test("keeps cache writes in one database call and preserves failure visibility", async () => {
  const { client, calls } = createClient({
    rpcErrorAt: "persist_campaign_metrics_cache",
  });

  await assert.rejects(
    refreshCampaignMetricsCache(Date.now(), client),
    /simulated metric RPC failure/u,
  );
  assert.equal(calls.persistence.length, 1);
  assert.equal(calls.tableWrites.length, 0);
});
