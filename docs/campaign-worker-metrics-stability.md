# Estabilização de envio e métricas

**Data da investigação:** 26/12/2026.  
**Escopo de produção:** somente leituras PostgREST e leitura dos logs disponíveis. Nenhum worker foi iniciado, nenhuma campanha foi enviada/pausada/retomada, nenhum SQL foi aplicado e nada foi publicado.

## Resultado

- O refresh agora calcula e persiste cada rollup principal e de lembrete separadamente. A reputação tem cálculo e gravação próprios.
- Cada operação de métrica usa o prazo restante do refresh; o prazo total continua limitado a 45 segundos, com 5 segundos de margem em relação ao orçamento interno de 60 segundos. Falhas ficam isoladas por métrica e não rejeitam o refresh inteiro.
- As consultas de lembretes usam uma RPC em lote e um índice parcial. As duas funções de reputação juntam os eventos por destinatário ou ID do provedor, mantendo a mesma coorte e os mesmos numeradores.
- O worker registra duração total, resultado das métricas e se conseguiu liberar o lock. A tentativa de liberar o lock tem timeout de 5 segundos e continua usando o token da concessão.
- O SQL da RECOMPRA está em [`supabase/operations/recompra_retry_queue_cleanup.sql`](../supabase/operations/recompra_retry_queue_cleanup.sql). Ele altera somente `status`, de `pendente` para `erro`, nas linhas indicadas.
- A função nova e as substituições de reputação estão em [`supabase/migrations/202612260030_independent_campaign_metrics_refresh.sql`](../supabase/migrations/202612260030_independent_campaign_metrics_refresh.sql). A migração não foi aplicada em nenhum Supabase.

## Evidências observadas

### Comprovado nos dados e logs disponíveis

- Na leitura do lock em 26/12, `owner_token` estava ausente, `locked_until` era `1970-01-01T00:00:00Z` e `updated_at` era `2026-12-26T12:55:21Z`.
- A leitura de `destinatario` retornou **zero** linhas `processando` no total. As leituras separadas de RECUPERAR (`474930ff-c12b-4261-98c3-ba4152426d57`) e RECOMPRA (`b173e11e-1f41-4d6d-86df-5fe8785a0dd0`) também retornaram zero; portanto, nenhuma reserva estava vencida pelo limite de 15 minutos naquele momento.
- Entre as 40 linhas mais recentes de `enviado_em` da RECUPERAR, os horários cobriam `11:53:45.362Z`–`11:53:58.227Z`; os intervalos medidos foram 150–417 ms, mediana 335 ms. Essa é uma amostra de timestamps persistidos, não uma medição direta do início das chamadas ao provedor.
- Os logs de aplicação disponíveis registraram **13** falhas por `statement timeout` em “Resultados do envio” (`Campaign recipient summary failed`) e **16** em diagnósticos de exclusão. Também registraram **114** falhas de rede `ECONNRESET` durante o processamento de eventos do Resend.
- Os logs disponíveis não continham registros de início/fim do worker nem de aquisição/liberação do lock que permitissem ligar aqueles timestamps de envio ao ciclo específico do worker. Os novos logs agregados devem permitir essa correlação em uma execução futura.

### Causa comprovada e hipóteses

- **Comprovado:** a lentidão observada no painel coincide com consultas canceladas pelo banco por `statement timeout`.
- **Comprovado:** havia falhas temporárias de rede no processamento de eventos do Resend.
- **Ainda não comprovado:** que timeouts de métricas ou banco causaram a oscilação do ritmo de envio. Os logs acessíveis não registram um ciclo completo do worker nem uma falha de lock. A amostra de `enviado_em` não é suficiente para provar isso.
- **Ainda não comprovado:** que o ciclo completo do worker termina abaixo do limite de dois minutos do Scheduled Deployment. O agente não iniciou o worker de produção, e os logs anteriores não continham duração total. O refresh de métricas está limitado a 45 segundos e a nova versão registra a duração do worker, mas a margem total deve ser confirmada em execução futura autorizada.

## Código antes e depois

Antes, o worker reunia vários rollups e a reputação em uma gravação atômica final:

```ts
const { data: principal } = await client.rpc("campaign_email_rollups", {
  p_campaign_ids: campaignIds,
  p_is_reminder: false,
});
const { data: reminders } = await client.rpc("campaign_email_rollups", {
  p_campaign_ids: reminderCampaignIds,
  p_is_reminder: true,
});
const { data: reputation } = await client.rpc(
  "account_campaign_reputation_counts_14d",
);
await client.rpc("persist_campaign_metrics_cache", {
  p_rollups: allRollups,
  p_reputation: reputation,
  p_update_reputation: true,
  p_calculated_at: calculatedAt,
});
```

Agora, cada resultado tem sua própria gravação; falha de um cálculo ou `UPSERT` não descarta os demais:

```ts
for (const campaign of campaignsToRefresh) {
  if (principalIsStale(campaign)) await refreshRollup(campaign.id, false);
  if (reminderIsStale(campaign)) await refreshRollup(campaign.id, true);
}

// Cada rollup grava um único item, sem atualizar reputação:
p_rollups: [rollup],
p_update_reputation: false

// A reputação grava sem depender de rollups:
p_rollups: [],
p_reputation: data,
p_update_reputation: true
```

As funções da migração mantêm os mesmos filtros de envio principal, janela de 14 dias, atribuição de evento por `destinatario_id` **ou** `resend_email_id`, denominadores e definições. A consulta de lembretes foi consolidada em uma chamada para o banco, sem busca individual por campanha.

## Demonstração manual em ambiente isolado

Foi usado um banco PGlite efêmero com dados sintéticos e um `fetch` simulado para o Resend. Nenhuma chamada de rede foi feita ao provedor. A demonstração invocou o refresh TypeScript e o SQL de atualização de cache; não usou `node:test` nem outro executor de testes automatizados.

| Medição | Resultado da demonstração |
|---|---:|
| Destinatários sintéticos / eventos | 10.000 / 3.122 |
| Rollups persistidos | 14 |
| Cache de reputação persistido | 1 |
| Divergências entre rollup persistido e função calculada | 0 |
| Refresh TypeScript completo | 185,24 ms |
| Rollup principal por campanha | 13,35–24,61 ms |
| Rollup de lembrete por campanha | 10,72–13,26 ms |
| Busca de campanhas com lembrete | 2,47 ms |
| Reputação por campanha / conta em 14 dias | 13,47 / 19,32 ms |
| Gravação individual de métrica | 0,58–5,97 ms |
| Lock de teste | adquirido; liberado pelo token; livre ao final |
| Envios simulados | 12 de 12 resultados; intervalo entre chamadas 125,01–136,18 ms (mediana 125,86 ms) |

O limite de comparação das consultas foi **1.000 ms**, o mesmo limite usado na verificação SQL existente. Esses tempos descrevem somente o fixture PGlite local, não o Supabase de produção. O ensaio mediu o intervalo mínimo do sender atual (125 ms); não reproduziu uma hora de atividade para demonstrar os 2.000 envios/hora. O limite horário permanece inalterado no código.

Na comparação das funções antigas e novas sobre um fixture sintético, os quatro valores de reputação da conta ficaram iguais (`10.000 enviados`, `8.000 entregues`, `660 bounces permanentes`, `1.229 reclamações`); para uma campanha, também ficaram iguais (`1.500`, `1.500`, `96`, `189`, respectivamente). Isso demonstra equivalência nesse fixture, não substitui uma comparação de produção.

### Ensaio do SQL da RECOMPRA

O bloco de [`recompra_retry_queue_cleanup.sql`](../supabase/operations/recompra_retry_queue_cleanup.sql) foi executado somente no PGlite com linhas sintéticas:

- Elegíveis antes: **2**.
- Alterados: **2**.
- Elegíveis depois: **0**.
- As duas linhas mudaram para `erro`; a linha `pendente` com zero tentativas permaneceu pendente.
- RECUPERAR: **1** `processando`, **1** com mais de 15 minutos.
- RECOMPRA: **2** `processando`, **1** com mais de 15 minutos.

Esses números são exclusivamente do banco de teste e não representam contagens de produção. O SQL usa `coalesce(processando_em, criado_em) < now() - interval '15 minutes'`, igual ao critério atual de recuperação. Ele não apaga destinatários nem eventos e não altera RECUPERAR.

## Verificações executadas e não executadas

- `pnpm --filter @workspace/api-server run typecheck`: **passou**.
- Nenhum teste automatizado foi criado ou executado, conforme o escopo.
- Nenhuma screenshot foi tirada.
- `artifacts/amoconecta/src/pages/campaigns.tsx` não foi alterado. Como o layout e os textos da tela não mudaram, não foi feita captura visual; a aparência renderizada permanece sem verificação por screenshot.

## Aplicação futura e conferência visual

1. Ensaiar a migração `202612260030_independent_campaign_metrics_refresh.sql` no Supabase de teste. Aplicá-la manualmente no banco compartilhado **antes** da versão da API que chama `campaign_reminder_campaign_ids`.
2. Publicar API e web no Repl principal.
3. No Repl separado do Scheduled Deployment, desabilitar primeiro `artifacts/api-server/.replit-artifact/artifact.toml` (renomear para `artifact.toml.disabled`, conforme a regra de operação existente), conferir que o comando aponta para `pnpm --filter @workspace/api-server run worker` e só então publicar o worker.
4. Em uma execução autorizada futura, conferir no log `AmoConecta worker finished` o tempo total abaixo de 120.000 ms; conferir `lockReleased: true`, ausência de `failures` e registros separados de persistência por campanha/tipo e reputação.
5. Para a revisão visual posterior, abrir “Resultados do envio” para uma campanha com lembretes e outra sem lembretes; conferir que principais, lembretes, reputação e indicador de atualização aparecem como antes. Nenhuma mudança visual foi solicitada ou feita nesta entrega.
6. O operador pode executar o SQL da RECOMPRA manualmente, após conferir os números de **antes** no banco alvo. A transação altera somente as linhas elegíveis da RECOMPRA e termina com contagens antes/alterados/depois; o agente não executou esse SQL em produção.
