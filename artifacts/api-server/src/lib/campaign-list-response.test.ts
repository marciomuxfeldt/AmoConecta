import assert from "node:assert/strict";
import test from "node:test";
import {
  CampaignEmailValidationJobStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  GetCampaignExclusionsResponse,
  ListCampaignsResponse,
} from "@workspace/api-zod";

test("campaign status contract contains all six database states", () => {
  assert.deepEqual(Object.values(CampaignStatus), [
    "rascunho",
    "agendada",
    "enviando",
    "pausada",
    "concluida",
    "cancelada",
  ]);
});

test("recipient status contract contains all database states", () => {
  assert.deepEqual(Object.values(CampaignRecipientStatus), [
    "pendente",
    "processando",
    "enviado",
    "entregue",
    "aberto",
    "clicado",
    "bounce",
    "erro",
    "suprimido",
    "bloqueado_modo_teste",
    "bloqueado_desengajado",
    "bloqueado_validacao_email",
  ]);
});

test("exclusion response validates every recipient database status", () => {
  const recipientStatuses = Object.values(CampaignRecipientStatus);
  const emptyPeriod = {
    enviados: 0,
    entregues: 0,
    bounces_permanentes: 0,
    reclamacoes: 0,
    taxa_bounce: 0,
    taxa_reclamacao: 0,
  };
  const emptyPauseRule = {
    envios_minimos: 0,
    bounce_percentual: 0,
    reclamacao_percentual: 0,
    reclamacoes_minimas: 0,
  };
  const response = {
    provedores: [],
    excluidos: recipientStatuses.map((status, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      email: `person${index}@example.test`,
      nome: null,
      status,
      excluido_em: "2026-11-23T00:00:00.000Z",
      exclusao_motivo: "Teste",
      excluido_por_nome: null,
      excluido_por_email: null,
    })),
    total_excluidos: recipientStatuses.length,
    pendentes_na_fila: 0,
    exclusoes_desde_pausa: 0,
    retomada_em: null,
    retomada_enviados_base: null,
    acumulada: emptyPeriod,
    periodo_atual: emptyPeriod,
    limites_pausa: {
      catastrofe: emptyPauseRule,
      normal: emptyPauseRule,
    },
  };

  assert.equal(
    GetCampaignExclusionsResponse.parse(response).excluidos.length,
    recipientStatuses.length,
  );
  const invalidResponse = {
    ...response,
    excluidos: [
      { ...response.excluidos[0]!, status: "status_desconhecido" },
      ...response.excluidos.slice(1),
    ],
  };
  assert.equal(GetCampaignExclusionsResponse.safeParse(invalidResponse).success, false);
});

test("email validation job status contract matches the database constraint", () => {
  assert.deepEqual(Object.values(CampaignEmailValidationJobStatus), [
    "pendente",
    "processando",
    "sem_creditos",
    "erro",
    "concluida",
    "cancelada",
  ]);
});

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
