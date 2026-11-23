import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const migration = await readFile(
  new URL("../../../../supabase/migrations/202611220028_campaign_metrics_scale.sql", import.meta.url),
  "utf8",
);
const atomicWriteMigration = await readFile(
  new URL("../../../../supabase/migrations/202611230029_campaign_metrics_cache_atomic_write.sql", import.meta.url),
  "utf8",
);
const scenarioVerification = await readFile(
  new URL("../../../../supabase/verification/campaign_metrics_refresh_scenarios.sql", import.meta.url),
  "utf8",
);
const normalizeMigration = await readFile(
  new URL("../../../../supabase/migrations/202610050020_email_validation.sql", import.meta.url),
  "utf8",
);
const reputationMigration = await readFile(
  new URL("../../../../supabase/migrations/202610030019_account_campaign_reputation_14d.sql", import.meta.url),
  "utf8",
);
const rollupMigration = await readFile(
  new URL("../../../../supabase/migrations/202611170024_campaign_read_metrics.sql", import.meta.url),
  "utf8",
);

const campaignA = "00000000-0000-0000-0000-000000000101";
const campaignB = "00000000-0000-0000-0000-000000000102";
const campaignC = "00000000-0000-0000-0000-000000000103";
const recipientA = "00000000-0000-0000-0000-000000000201";
const recipientB = "00000000-0000-0000-0000-000000000202";
const oldRecipient = "00000000-0000-0000-0000-000000000203";
let verification;

before(async () => {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE campanha (
      id uuid PRIMARY KEY,
      status text NOT NULL DEFAULT 'concluida',
      incluir_desengajados boolean NOT NULL DEFAULT false
    );
    CREATE TABLE destinatario (
      id uuid PRIMARY KEY,
      campanha_id uuid NOT NULL REFERENCES campanha(id),
      email text,
      status text NOT NULL,
      is_lembrete boolean NOT NULL DEFAULT false,
      enviado_em timestamptz,
      entregue_em timestamptz,
      aberto_em timestamptz,
      clicado_em timestamptz,
      descadastrado_em timestamptz,
      resend_email_id text
    );
    CREATE TABLE evento_email (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      campanha_id uuid REFERENCES campanha(id),
      destinatario_id uuid REFERENCES destinatario(id),
      resend_email_id text,
      email text,
      tipo text NOT NULL,
      bounce_permanente boolean,
      bounce_tipo_bruto text
    );
  `);

  const normalizeStart = normalizeMigration.indexOf(
    "CREATE OR REPLACE FUNCTION public.normalize_email(",
  );
  const normalizeEnd = normalizeMigration.indexOf(
    "COMMENT ON FUNCTION public.normalize_email",
    normalizeStart,
  );
  assert.ok(normalizeStart >= 0 && normalizeEnd > normalizeStart);
  await db.exec(normalizeMigration.slice(normalizeStart, normalizeEnd));

  await db.exec(reputationMigration);
  const rollupStart = rollupMigration.indexOf(
    "CREATE OR REPLACE FUNCTION public.campaign_email_rollups(",
  );
  const rollupEnd = rollupMigration.indexOf(
    "-- Projection for the summary screen only.",
    rollupStart,
  );
  assert.ok(rollupStart >= 0 && rollupEnd > rollupStart);
  await db.exec(rollupMigration.slice(rollupStart, rollupEnd));

  await db.exec(`
    INSERT INTO campanha(id,status) VALUES
      ('${campaignA}','enviando'),
      ('${campaignB}','concluida'),
      ('${campaignC}','cancelada');
    INSERT INTO destinatario(
      id,campanha_id,email,status,is_lembrete,enviado_em,entregue_em,resend_email_id
    ) VALUES
      ('${recipientA}','${campaignA}','a@example.test','bounce',false,now()-interval '2 days',
        now()-interval '2 days','resend-a'),
      ('${recipientB}','${campaignA}','b@example.test','entregue',true,now()-interval '3 days',
        now()-interval '3 days','resend-b'),
      ('${oldRecipient}','${campaignB}','old@example.test','enviado',false,now()-interval '15 days',
        now()-interval '15 days','resend-old');
    INSERT INTO evento_email(
      campanha_id,destinatario_id,resend_email_id,email,tipo,bounce_permanente,bounce_tipo_bruto
    ) VALUES
      ('${campaignA}','${recipientA}',null,' A@EXAMPLE.TEST ','email.bounced',true,'hard'),
      ('${campaignA}',null,'resend-b','b@example.test','email.complained',null,null),
      ('${campaignA}','${recipientB}','resend-b','b@example.test','email.bounced',false,'soft'),
      ('${campaignA}',null,null,'event-only@example.test','email.sent',null,null),
      ('${campaignB}','${oldRecipient}','resend-old','old@example.test','email.complained',null,null);
  `);

  const results = await db.exec(migration);
  verification = results
    .filter((result) =>
      result.fields.some((field) => field.name === "campaign_cache_rows"),
    )
    .at(-1)?.rows?.[0];

  await db.exec(atomicWriteMigration);
});

after(() => db.close());

test("migration seeds one cache row per campaign and send type", async () => {
  assert.ok(verification);
  assert.equal(Number(verification.campaign_cache_rows), 6);
  assert.equal(Number(verification.expected_campaign_rows), 6);
  assert.equal(Number(verification.reputation_cache_rows), 1);
  assert.equal(Number(verification.campaign_value_mismatches), 0);
  assert.equal(Number(verification.reputation_value_mismatches), 0);

  const { rows } = await db.query(`
    SELECT campanha_id,is_lembrete,calculado_em
    FROM public.campaign_email_rollup_cache
    ORDER BY campanha_id,is_lembrete
  `);
  assert.deepEqual(
    rows.map((row) => [row.campanha_id, row.is_lembrete]),
    [
      [campaignA, false],
      [campaignA, true],
      [campaignB, false],
      [campaignB, true],
      [campaignC, false],
      [campaignC, true],
    ],
  );
  assert.ok(rows.every((row) => row.calculado_em != null));
  assert.equal(new Set(rows.map((row) => String(row.calculado_em))).size, 1);
});

test("cached rollup columns match each live function result, including empty campaigns", async () => {
  const { rows: cachedRows } = await db.query(`
    SELECT *
    FROM public.campaign_email_rollup_cache
    ORDER BY campanha_id,is_lembrete
  `);
  const metricColumns = [
    "destinatarios",
    "enviados",
    "entregues",
    "aberturas",
    "cliques",
    "bounces",
    "bouncesPermanentes",
    "bouncesTemporarios",
    "bouncesIndeterminados",
    "reclamacoes",
    "descadastros",
  ];

  for (const cached of cachedRows) {
    const { rows: liveRows } = await db.query(
      "SELECT * FROM public.campaign_email_rollups(ARRAY[$1::uuid],$2)",
      [cached.campanha_id, cached.is_lembrete],
    );
    const live = liveRows[0] ?? {};
    for (const column of metricColumns) {
      assert.equal(
        Number(cached[column]),
        Number(live[column] ?? 0),
        `${cached.campanha_id} reminder=${cached.is_lembrete} ${column}`,
      );
    }
  }
});

test("migration reports calculation duration without a performance threshold", () => {
  assert.ok(verification);
  for (const column of [
    "rollup_principal_ms",
    "rollup_lembrete_ms",
    "reputation_ms",
    "total_calculation_ms",
  ]) {
    assert.ok(Number.isFinite(Number(verification[column])), column);
    assert.ok(Number(verification[column]) >= 0, column);
  }
  assert.equal(
    Number(verification.total_calculation_ms),
    Number(verification.rollup_principal_ms) +
      Number(verification.rollup_lembrete_ms) +
      Number(verification.reputation_ms),
  );
});

test("cache tables are private to the worker service role", async () => {
  for (const table of [
    "campaign_email_rollup_cache",
    "account_campaign_reputation_cache",
  ]) {
    const { rows } = await db.query(`
      SELECT
        has_table_privilege('anon', 'public.${table}', 'SELECT') AS anon_select,
        has_table_privilege('authenticated', 'public.${table}', 'SELECT') AS authenticated_select,
        has_table_privilege('service_role', 'public.${table}', 'SELECT') AS service_select
    `);
    assert.equal(rows[0].anon_select, false);
    assert.equal(rows[0].authenticated_select, false);
    assert.equal(rows[0].service_select, true);
  }
});

test("atomic cache writer rolls back both tables when the second upsert fails", async () => {
  const { rows: originalRollups } = await db.query(
    `SELECT enviados,calculado_em
     FROM public.campaign_email_rollup_cache
     WHERE campanha_id=$1 AND is_lembrete=false`,
    [campaignA],
  );
  const { rows: originalReputation } = await db.query(
    "SELECT metricas,calculado_em FROM public.account_campaign_reputation_cache WHERE id=1",
  );
  assert.equal(originalRollups.length, 1);
  assert.equal(originalReputation.length, 1);

  await db.exec(`
    CREATE FUNCTION public.test_reject_reputation_cache_write()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $trigger$
    BEGIN
      IF NEW.metricas ->> 'force_failure' = 'true' THEN
        RAISE EXCEPTION 'forced test failure after rollup upsert';
      END IF;
      RETURN NEW;
    END;
    $trigger$;
    CREATE TRIGGER test_reject_reputation_cache_write
      BEFORE INSERT OR UPDATE ON public.account_campaign_reputation_cache
      FOR EACH ROW
      EXECUTE FUNCTION public.test_reject_reputation_cache_write();
  `);

  const nextCalculatedAt = "2026-11-23T12:00:00.000Z";
  const changedRollup = {
    campanha_id: campaignA,
    is_lembrete: false,
    destinatarios: 1,
    enviados: 999,
    entregues: 1,
    aberturas: 0,
    cliques: 0,
    bounces: 0,
    bouncesPermanentes: 0,
    bouncesTemporarios: 0,
    bouncesIndeterminados: 0,
    reclamacoes: 0,
    descadastros: 0,
  };

  await assert.rejects(
    db.query(
      `SELECT public.persist_campaign_metrics_cache(
        $1::jsonb,$2::jsonb,true,$3::timestamptz
      )`,
      [
        JSON.stringify([changedRollup]),
        JSON.stringify({ force_failure: true }),
        nextCalculatedAt,
      ],
    ),
    /forced test failure after rollup upsert/u,
  );

  await db.exec(`
    DROP TRIGGER test_reject_reputation_cache_write
      ON public.account_campaign_reputation_cache;
    DROP FUNCTION public.test_reject_reputation_cache_write();
  `);

  const { rows: rollupsAfterFailure } = await db.query(
    `SELECT enviados,calculado_em
     FROM public.campaign_email_rollup_cache
     WHERE campanha_id=$1 AND is_lembrete=false`,
    [campaignA],
  );
  const { rows: reputationAfterFailure } = await db.query(
    "SELECT metricas,calculado_em FROM public.account_campaign_reputation_cache WHERE id=1",
  );
  assert.deepEqual(rollupsAfterFailure, originalRollups);
  assert.deepEqual(reputationAfterFailure, originalReputation);

  const { rows: privilegeRows } = await db.query(`
    SELECT
      has_function_privilege(
        'anon',
        'public.persist_campaign_metrics_cache(jsonb,jsonb,boolean,timestamptz)',
        'EXECUTE'
      ) AS anon_execute,
      has_function_privilege(
        'authenticated',
        'public.persist_campaign_metrics_cache(jsonb,jsonb,boolean,timestamptz)',
        'EXECUTE'
      ) AS authenticated_execute,
      has_function_privilege(
        'service_role',
        'public.persist_campaign_metrics_cache(jsonb,jsonb,boolean,timestamptz)',
        'EXECUTE'
      ) AS service_execute
  `);
  assert.equal(privilegeRows[0].anon_execute, false);
  assert.equal(privilegeRows[0].authenticated_execute, false);
  assert.equal(privilegeRows[0].service_execute, true);

  const { rows: successRows } = await db.query(
    `SELECT public.persist_campaign_metrics_cache(
      $1::jsonb,$2::jsonb,true,$3::timestamptz
    )`,
    [
      JSON.stringify([changedRollup]),
      JSON.stringify({ updated: true }),
      nextCalculatedAt,
    ],
  );
  assert.ok(successRows);

  const { rows: committedRollup } = await db.query(
    `SELECT enviados,calculado_em
     FROM public.campaign_email_rollup_cache
     WHERE campanha_id=$1 AND is_lembrete=false`,
    [campaignA],
  );
  const { rows: committedReputation } = await db.query(
    "SELECT metricas,calculado_em FROM public.account_campaign_reputation_cache WHERE id=1",
  );
  assert.equal(Number(committedRollup[0].enviados), 999);
  assert.equal(new Date(committedRollup[0].calculado_em).toISOString(), nextCalculatedAt);
  assert.deepEqual(committedReputation[0].metricas, { updated: true });
  assert.equal(new Date(committedReputation[0].calculado_em).toISOString(), nextCalculatedAt);
});

test("timing verification reports typical and full cycles in one final result", async () => {
  const results = await db.exec(scenarioVerification);
  const timing = results
    .filter((result) =>
      result.fields.some((field) => field.name === "total_ms"),
    )
    .at(-1)?.rows;

  assert.ok(timing);
  assert.deepEqual(timing.map((row) => row.scenario), [
    "ciclo_tipico",
    "ciclo_completo",
  ]);
  assert.equal(Number(timing[0].campanhas), 1);
  assert.equal(Number(timing[1].campanhas), 3);
  assert.ok(timing.every((row) => Number(row.total_ms) >= 0));
});
