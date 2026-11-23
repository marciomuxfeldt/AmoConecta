import assert from "node:assert/strict";
import test from "node:test";
import { ListCampaignsResponse } from "@workspace/api-zod";

test("campaign list accepts canceled campaigns with missing cached metrics", () => {
  const result = ListCampaignsResponse.parse([
    {
      id: "00000000-0000-4000-8000-000000000001",
      nome: "Campanha cancelada",
      status: "cancelada",
      enviados: null,
      entregues: null,
      abertos: null,
      clicados: null,
      destinatarios_total: null,
      metricas_calculadas_em: null,
      agendada_para: null,
      criado_em: "2026-11-23T00:00:00.000Z",
      criado_por_nome: null,
      criado_por_email: null,
    },
  ]);

  assert.equal(result[0]?.status, "cancelada");
  assert.equal(result[0]?.enviados, null);
  assert.equal(result[0]?.metricas_calculadas_em, null);
});
