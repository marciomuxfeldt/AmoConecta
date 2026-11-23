import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const migrationPath = new URL(
  "../../../../supabase/migrations/202611220028_campaign_metrics_scale.sql",
  import.meta.url,
);
const migration = await readFile(migrationPath, "utf8");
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
const recipientA = "00000000-0000-0000-0000-000000000201";
const recipientB = "00000000-0000-0000-0000-000000000202";
const oldRecipient = "00000000-0000-0000-0000-000000000203";
let verificationRows;

before(async () => {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE campanha (
      id uuid PRIMARY KEY,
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
  const triggerStart = normalizeMigration.indexOf(
    "CREATE OR REPLACE FUNCTION public.normalize_email_before_write()",
  );
  const triggerEnd = normalizeMigration.indexOf(
    "CREATE TABLE IF NOT EXISTS public.verificacao_email",
    triggerStart,
  );
  assert.ok(normalizeStart >= 0 && normalizeEnd > normalizeStart);
  assert.ok(triggerStart >= 0 && triggerEnd > triggerStart);
  await db.exec(normalizeMigration.slice(normalizeStart, normalizeEnd));
  // Add the recipient constraint only after the canonical normalizer exists.
  await db.exec(`
    ALTER TABLE destinatario ADD CONSTRAINT destinatario_email_normalizado_check
      CHECK (
        email = public.normalize_email(email)
        AND email !~ '[[:space:]]'
      ) NOT VALID;
    ALTER TABLE destinatario VALIDATE CONSTRAINT destinatario_email_normalizado_check;
  `);
  await db.exec(normalizeMigration.slice(triggerStart, triggerEnd));
  await db.exec(`
    CREATE TRIGGER evento_email_normalize_email
      BEFORE INSERT OR UPDATE OF email ON evento_email
      FOR EACH ROW EXECUTE FUNCTION public.normalize_email_before_write();
    CREATE INDEX evento_email_resend_email_id_idx
      ON evento_email(resend_email_id);
    CREATE INDEX evento_email_destinatario_tipo_idx
      ON evento_email(destinatario_id,tipo);
  `);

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
    ALTER TABLE destinatario VALIDATE CONSTRAINT destinatario_email_normalizado_check;
    INSERT INTO campanha(id) VALUES ('${campaignA}'),('${campaignB}');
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
  verificationRows = results
    .filter((result) => result.fields.some((field) => field.name === "secao"))
    .at(-1).rows;
});

after(() => db.close());

test("rollup output stays equal for both message types and every campaign", () => {
  const comparisons = verificationRows.filter(
    (row) => row.secao === "comparacao" && row.funcao == null,
  );
  assert.equal(comparisons.length, 4);
  assert.ok(comparisons.every((row) => row.iguais === true));
});

test("the account reputation JSON remains exactly equal", () => {
  const comparison = verificationRows.find(
    (row) =>
      row.secao === "comparacao" &&
      row.funcao === "account_campaign_reputation_counts_14d",
  );
  assert.ok(comparison);
  assert.equal(comparison.iguais, true);
  assert.deepEqual(comparison.nova, comparison.anterior);
});

test("both performance measurements are returned with the requested thresholds", () => {
  const timings = verificationRows.filter((row) => row.secao === "medicao");
  assert.deepEqual(
    timings.map((row) => [row.funcao, row.limite_ms]).sort(),
    [
      ["account_campaign_reputation_counts_14d", 500],
      ["campaign_email_rollups", 1500],
    ].sort(),
  );
  for (const row of timings) {
    assert.ok(Number(row.duracao_ms) >= 0);
    assert.equal(row.aprovado, Number(row.duracao_ms) < row.limite_ms);
  }
});

test("migration refuses data that violates the stored normalized-email invariant", async () => {
  await db.exec(`
    ALTER TABLE evento_email DISABLE TRIGGER evento_email_normalize_email;
    UPDATE evento_email SET email=' A@EXAMPLE.TEST ' WHERE id=(
      SELECT id FROM evento_email WHERE destinatario_id='${recipientA}' LIMIT 1
    );
    ALTER TABLE evento_email ENABLE TRIGGER evento_email_normalize_email;
  `);

  await assert.rejects(
    db.exec(migration),
    /Migração interrompida: e-mails divergentes/u,
  );
  await db.exec("ROLLBACK");
});
