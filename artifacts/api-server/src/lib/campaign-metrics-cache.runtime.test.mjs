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
  campaigns = [{ id: campaignId }],
  rollupCache = [],
  reputationCache = null,
  rollups = { false: [], true: [] },
  reputation = { total_enviado: 12, total_entregue: 11 },
  rpcErrorAt = null,
} = {}) {
  const calls = { rpc: [], upserts: [], reads: [] };
  const tableData = {
    campanha: campaigns,
    campaign_email_rollup_cache: rollupCache,
    account_campaign_reputation_cache: reputationCache,
  };

  function resultFor(table, state) {
    if (state.operation === "upsert") {
      calls.upserts.push({
        table,
        rows: state.rows,
        options: state.options,
      });
      return { data: null, error: null };
    }
    calls.reads.push({ table, filters: state.filters });
    let data = tableData[table];
    if (table === "account_campaign_reputation_cache" && state.single) {
      data = data ?? null;
    }
    return { data, error: null };
  }

  const client = {
    from(table) {
      const state = { operation: "select", filters: {}, single: false };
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
      const builder = {
        abortSignal(signal) {
          assert.ok(signal instanceof AbortSignal);
          return builder;
        },
        then(resolve, reject) {
          const result = name === "campaign_email_rollups"
            ? rollups[String(args.p_is_reminder)]
            : reputation;
          const error = rpcErrorAt ===
            `${name}:${String(args?.p_is_reminder ?? "")}`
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
  assert.equal(calls.upserts.length, 0);
});

test("reserves five seconds before the one-minute worker cycle boundary", async () => {
  const { client, calls } = createClient();
  const result = await refreshCampaignMetricsCache(Date.now() - 25_000, client);

  assert.deepEqual(result, { status: "skipped", reason: "cycle_budget" });
  assert.equal(calls.reads.length, 0);
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.upserts.length, 0);
});

test("skips calculation while both cache groups are inside the three-minute interval", async () => {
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
  assert.equal(calls.upserts.length, 0);
});

test("refreshes both rollup modes and reputation, then bulk-upserts one row per pair", async () => {
  const rollup = {
    campanha_id: campaignId,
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
  const accountMetrics = { total_enviado: 8, total_entregue: 7 };
  const { client, calls } = createClient({
    rollups: { false: [rollup], true: [] },
    reputation: accountMetrics,
  });

  const result = await refreshCampaignMetricsCache(Date.now(), client);

  assert.deepEqual(result, { status: "refreshed", campaigns: 1 });
  assert.deepEqual(
    calls.rpc.map(({ name, args }) => [name, args?.p_is_reminder]),
    [
      ["campaign_email_rollups", false],
      ["campaign_email_rollups", true],
      ["account_campaign_reputation_counts_14d", undefined],
    ],
  );
  const rollupUpserts = calls.upserts.filter(
    (call) => call.table === "campaign_email_rollup_cache",
  );
  assert.equal(rollupUpserts.length, 1);
  assert.equal(rollupUpserts[0].rows.length, 2);
  assert.equal(
    rollupUpserts[0].options.onConflict,
    "campanha_id,is_lembrete",
  );
  const [main, reminder] = rollupUpserts[0].rows;
  assert.equal(main.is_lembrete, false);
  assert.equal(main.enviados, 8);
  assert.equal(reminder.is_lembrete, true);
  assert.equal(reminder.enviados, 0);
  assert.equal(main.calculado_em, reminder.calculado_em);

  const accountUpserts = calls.upserts.filter(
    (call) => call.table === "account_campaign_reputation_cache",
  );
  assert.equal(accountUpserts.length, 1);
  assert.deepEqual(accountUpserts[0].rows, {
    id: 1,
    metricas: accountMetrics,
    calculado_em: main.calculado_em,
  });
});

test("does not persist partial results when one live rollup call fails", async () => {
  const { client, calls } = createClient({
    rpcErrorAt: "campaign_email_rollups:true",
    rollups: {
      false: [{ campanha_id: campaignId, enviados: 1 }],
      true: [],
    },
  });

  await assert.rejects(
    refreshCampaignMetricsCache(Date.now(), client),
    /simulated metric RPC failure/u,
  );
  assert.equal(calls.rpc.length, 2);
  assert.equal(calls.upserts.length, 0);
});
