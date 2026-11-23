import { Router, type IRouter, type Request, type Response } from "express";
import {
  CreateBiExportBody,
  CreateBiExportResponse,
  DownloadBiExportParams,
  GetBiExportParams,
  GetBiExportResponse,
  GetEmailBrandingResponse,
  GetEngagementReputationResponse,
  GetEngagementSummaryResponse,
  ListBiExportsResponse,
  UpdateEmailBrandingBody,
  UpdateEmailBrandingResponse,
} from "@workspace/api-zod";
import { getSupabaseUser } from "./auth";
import { recordAuditEvent, teamAuditActor } from "../lib/audit-events";
import { supabaseAdminClient } from "../lib/supabase";
import {
  countChronicDisengagedContacts,
  getEmailBrandingSettings,
  updateEmailBrandingSettings,
} from "../lib/email-branding";
import { openBiExportCsv } from "../lib/worker-export";
import { getTechnicalError } from "../lib/technical-error";

const router: IRouter = Router();
const BI_EXPORT_COLUMNS =
  "id,campanha_id,status,filtro,periodo_inicio,periodo_fim,linhas_processadas,total_linhas,caminho_objeto,erro,criado_em,concluido_em,expira_em";
const BI_EXPORT_FILTERS = new Set([
  "todos",
  "clicaram",
  "abriram_sem_clicar",
  "nao_abriram",
  "bounce_ou_reclamacao",
]);

function reportError(req: Request, operation: string, error: unknown): void {
  req.log.error(
    { requestId: req.id, technicalError: getTechnicalError(error) },
    operation,
  );
}

function toBiExportResponse(row: Record<string, unknown>) {
  const expiresAt =
    typeof row.expira_em === "string" ? Date.parse(row.expira_em) : NaN;
  const available =
    row.status === "concluida" &&
    typeof row.caminho_objeto === "string" &&
    row.caminho_objeto.length > 0 &&
    Number.isFinite(expiresAt) &&
    expiresAt > Date.now();
  const safeError =
    row.status === "erro"
      ? "Não foi possível gerar esta exportação. Tente novamente."
      : null;
  return GetBiExportResponse.parse({
    id: row.id,
    campanha_id: row.campanha_id ?? null,
    filtro: BI_EXPORT_FILTERS.has(String(row.filtro)) ? row.filtro : "todos",
    periodo_inicio: row.periodo_inicio ?? null,
    periodo_fim: row.periodo_fim ?? null,
    status: row.status,
    total_linhas: row.total_linhas ?? null,
    linhas_processadas: row.linhas_processadas ?? 0,
    criado_em: row.criado_em,
    concluido_em: row.concluido_em ?? null,
    expira_em: row.expira_em ?? null,
    erro: safeError,
    disponivel_para_download: available,
  });
}

async function requireSession(req: Request, res: Response): Promise<boolean> {
  const user = await getSupabaseUser(req, res);
  if (user) return true;
  if (!res.headersSent) {
    res.status(401).json({ error: "Sessão inválida ou expirada. Entre novamente." });
  }
  return false;
}

function filenamePart(value: string, fallback: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 60)
    .replace(/-+$/gu, "");
  return slug || fallback;
}

function exportDatePart(value: unknown): string {
  const date = typeof value === "string" ? new Date(value) : new Date(NaN);
  return Number.isNaN(date.getTime())
    ? new Date().toISOString().slice(0, 10)
    : date.toISOString().slice(0, 10);
}

router.get("/email-branding", async (req, res): Promise<void> => {
  if (!(await requireSession(req, res))) return;
  try {
    const settings = await getEmailBrandingSettings();
    res.json(GetEmailBrandingResponse.parse(settings));
  } catch (error) {
    reportError(req, "Email branding settings could not be loaded", error);
    res.status(503).json({
      error: "Aplique a migração final do AmoConecta para carregar as configurações de e-mail.",
    });
  }
});

router.patch("/email-branding", async (req, res): Promise<void> => {
  const session = await getSupabaseUser(req, res);
  if (!session) {
    res.status(401).json({ error: "Sessão inválida ou expirada. Entre novamente." });
    return;
  }
  const parsed = UpdateEmailBrandingBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Informe uma cor hexadecimal válida." });
    return;
  }
  try {
    const settings = await updateEmailBrandingSettings(
      parsed.data.cor_botao_email,
    );
    try {
      await recordAuditEvent({
        actor: teamAuditActor(session.user),
        action: "email_branding_updated",
        entityType: "email_branding",
        metadata: { cor_botao_email: settings.cor_botao_email },
      });
    } catch (auditError) {
      reportError(
        req,
        "Email branding audit event could not be persisted",
        auditError,
      );
    }
    res.json(UpdateEmailBrandingResponse.parse(settings));
  } catch (error) {
    reportError(req, "Email branding settings could not be updated", error);
    res.status(503).json({
      error: "Não foi possível salvar a cor global dos botões.",
    });
  }
});

router.get("/engagement/summary", async (req, res): Promise<void> => {
  if (!(await requireSession(req, res))) return;
  try {
    const [count, stateResult] = await Promise.all([
      countChronicDisengagedContacts(),
      supabaseAdminClient()
        .from("estado_desengajamento")
        .select("calculado_em")
        .eq("id", 1)
        .maybeSingle(),
    ]);
    if (stateResult.error) throw stateResult.error;
    res.json(
      GetEngagementSummaryResponse.parse({
        desengajados_total: count,
        calculado_em: stateResult.data?.calculado_em ?? null,
      }),
    );
  } catch (error) {
    reportError(req, "Engagement summary could not be loaded", error);
    res.status(503).json({
      error: "Aplique a migração final do AmoConecta para carregar o resumo de engajamento.",
    });
  }
});

router.get("/engagement/reputation", async (req, res): Promise<void> => {
  if (!(await requireSession(req, res))) return;
  try {
    const { data, error } = await supabaseAdminClient()
      .from("account_campaign_reputation_cache")
      .select("metricas,calculado_em")
      .eq("id", 1)
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      res.json(
        GetEngagementReputationResponse.parse({
          periodo_inicio: null,
          periodo_fim: null,
          total_enviado: null,
          total_entregue: null,
          bounce: null,
          reclamacao: null,
          calculado_em: null,
        }),
      );
      return;
    }
    if (!data.metricas || typeof data.metricas !== "object" ||
      Array.isArray(data.metricas)) {
      throw new Error("O cache de reputação consolidada contém um resultado inválido.");
    }
    const counts = data.metricas as Record<string, unknown>;
    const totalSent = counts.total_enviado;
    const totalDelivered = counts.total_entregue;
    const hardBounces = counts.bounces_permanentes;
    const complaints = counts.reclamacoes;
    if (
      typeof counts.periodo_inicio !== "string" ||
      typeof counts.periodo_fim !== "string" ||
      typeof totalSent !== "number" ||
      typeof totalDelivered !== "number" ||
      typeof hardBounces !== "number" ||
      typeof complaints !== "number"
    ) {
      throw new Error("O cache de reputação consolidada contém campos inválidos.");
    }

    res.json(
      GetEngagementReputationResponse.parse({
        periodo_inicio: counts.periodo_inicio,
        periodo_fim: counts.periodo_fim,
        total_enviado: totalSent,
        total_entregue: totalDelivered,
        bounce: {
          quantidade: hardBounces,
          percentual: totalSent > 0 ? (hardBounces / totalSent) * 100 : 0,
          limite_revisao_percentual: 5,
          limite_pausa_percentual: 10,
        },
        reclamacao: {
          quantidade: complaints,
          percentual:
            totalDelivered > 0 ? (complaints / totalDelivered) * 100 : 0,
          limite_revisao_percentual: 0.1,
          limite_pausa_percentual: 0.5,
        },
        calculado_em: data.calculado_em,
      }),
    );
  } catch (error) {
    reportError(req, "Engagement reputation estimate could not be loaded", error);
    res.status(503).json({
      error: "Não foi possível carregar a estimativa de reputação dos últimos 14 dias.",
    });
  }
});

router.get("/bi-exports", async (req, res): Promise<void> => {
  if (!(await requireSession(req, res))) return;
  try {
    const { data, error } = await supabaseAdminClient()
      .from("exportacao_csv")
      .select(BI_EXPORT_COLUMNS)
      .order("criado_em", { ascending: false })
      .limit(50);
    if (error) throw error;
    res.json(
      ListBiExportsResponse.parse({
        jobs: (data ?? []).map((row) =>
          toBiExportResponse(row as Record<string, unknown>),
        ),
      }),
    );
  } catch (error) {
    reportError(req, "BI export jobs could not be listed", error);
    res.status(503).json({
      error: "Não foi possível carregar as exportações BI.",
    });
  }
});

router.post("/bi-exports", async (req, res): Promise<void> => {
  const session = await getSupabaseUser(req, res);
  if (!session) {
    res.status(401).json({ error: "Sessão inválida ou expirada. Entre novamente." });
    return;
  }
  const parsed = CreateBiExportBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Os filtros da exportação são inválidos." });
    return;
  }
  const { campanha_id, periodo_inicio, periodo_fim, filtro } = parsed.data;
  if (
    periodo_inicio &&
    periodo_fim &&
    Date.parse(`${periodo_fim}T00:00:00Z`) <
      Date.parse(`${periodo_inicio}T00:00:00Z`)
  ) {
    res.status(400).json({
      error: "A data final precisa ser igual ou posterior à data inicial.",
    });
    return;
  }
  if (campanha_id) {
    const { data: campaign, error } = await supabaseAdminClient()
      .from("campanha")
      .select("id")
      .eq("id", campanha_id)
      .maybeSingle();
    if (error) {
      reportError(req, "BI export campaign filter validation failed", error);
      res.status(503).json({ error: "Não foi possível validar a campanha." });
      return;
    }
    if (!campaign) {
      res.status(400).json({ error: "A campanha selecionada não existe." });
      return;
    }
  }
  try {
    const { data, error } = await supabaseAdminClient()
      .from("exportacao_csv")
      .insert({
        campanha_id,
        filtro,
        periodo_inicio,
        periodo_fim,
        status: "pendente",
      })
      .select(BI_EXPORT_COLUMNS)
      .single();
    if (error) throw error;
    try {
      await recordAuditEvent({
        actor: teamAuditActor(session.user),
        action: "bi_export_requested",
        entityType: "bi_export",
        entityId: data.id,
        metadata: {
          campanha_id,
          filtro,
          periodo_inicio,
          periodo_fim,
        },
      });
    } catch (auditError) {
      reportError(req, "BI export audit event could not be persisted", auditError);
    }
    res
      .status(202)
      .json(toBiExportResponse(data as Record<string, unknown>));
  } catch (error) {
    reportError(req, "BI export job could not be created", error);
    res.status(503).json({
      error: "Não foi possível solicitar a exportação BI.",
    });
  }
});

router.get("/bi-exports/:exportId", async (req, res): Promise<void> => {
  if (!(await requireSession(req, res))) return;
  const params = GetBiExportParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Identificador de exportação inválido." });
    return;
  }
  try {
    const { data, error } = await supabaseAdminClient()
      .from("exportacao_csv")
      .select(BI_EXPORT_COLUMNS)
      .eq("id", params.data.exportId)
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      res.status(404).json({ error: "Exportação não encontrada." });
      return;
    }
    res.json(toBiExportResponse(data as Record<string, unknown>));
  } catch (error) {
    reportError(req, "BI export job could not be loaded", error);
    res.status(503).json({ error: "Não foi possível carregar a exportação." });
  }
});

router.get(
  "/bi-exports/:exportId/download",
  async (req, res): Promise<void> => {
    if (!(await requireSession(req, res))) return;
    const params = DownloadBiExportParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: "Identificador de exportação inválido." });
      return;
    }
    try {
      const { data, error } = await supabaseAdminClient()
        .from("exportacao_csv")
        .select(
          "status,caminho_objeto,expira_em,partes_processadas,provedor_armazenamento,campanha_id,criado_em",
        )
        .eq("id", params.data.exportId)
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        res.status(404).json({ error: "Exportação não encontrada." });
        return;
      }
      if (data.status !== "concluida" || !data.caminho_objeto) {
        res.status(404).json({ error: "O arquivo ainda não está disponível." });
        return;
      }
      if (
        typeof data.expira_em !== "string" ||
        Date.parse(data.expira_em) <= Date.now()
      ) {
        await supabaseAdminClient()
          .from("exportacao_csv")
          .update({ status: "expirada", caminho_objeto: null })
          .eq("id", params.data.exportId)
          .eq("status", "concluida");
        res.status(404).json({ error: "O arquivo expirou." });
        return;
      }

      let campaignPart = "todas-campanhas";
      if (typeof data.campanha_id === "string" && data.campanha_id.length > 0) {
        const fallback = `campanha-${data.campanha_id.slice(0, 8)}`;
        campaignPart = fallback;
        try {
          const campaignResult = await supabaseAdminClient()
            .from("campanha")
            .select("nome")
            .eq("id", data.campanha_id)
            .maybeSingle();
          if (campaignResult.error) throw campaignResult.error;
          if (typeof campaignResult.data?.nome === "string") {
            campaignPart = filenamePart(campaignResult.data.nome, fallback);
          }
        } catch (error) {
          req.log.warn(
            {
              requestId: req.id,
              technicalError: getTechnicalError(error),
            },
            "BI export campaign name unavailable for download filename",
          );
        }
      }

      const filename = `amoconecta-export-${campaignPart}-${exportDatePart(data.criado_em)}.csv`;
      let file;
      try {
        file = await openBiExportCsv(
          data.caminho_objeto,
          Number(data.partes_processadas ?? 0),
          data.provedor_armazenamento === "app_storage"
            ? "app_storage"
            : "supabase",
        );
      } catch (error) {
        reportError(req, "BI export file could not be opened", error);
        res.status(502).json({
          error:
            "A exportação foi concluída, mas o arquivo não pôde ser lido do armazenamento. Tente novamente; se persistir, solicite uma nova exportação.",
        });
        return;
      }
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );
      res.setHeader("Cache-Control", "private, no-store");
      file.once("error", (error: unknown) => {
        reportError(req, "BI export file stream failed", error);
        if (!res.headersSent) {
          res.status(502).json({ error: "Não foi possível ler o arquivo CSV." });
        } else {
          res.destroy(error instanceof Error ? error : undefined);
        }
      });
      file.pipe(res);
    } catch (error) {
      reportError(req, "BI export record could not be loaded", error);
      if (!res.headersSent) {
        res.status(503).json({
          error:
            "Não foi possível consultar o estado da exportação. Tente novamente em instantes.",
        });
      } else {
        res.destroy(error instanceof Error ? error : undefined);
      }
    }
  },
);

export default router;