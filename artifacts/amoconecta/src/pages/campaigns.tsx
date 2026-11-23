import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useForm } from 'react-hook-form';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Clock3,
  FileCheck2,
  Inbox,
  LoaderCircle,
  LogOut,
  Mail,
  Menu,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Trash2,
  UploadCloud,
  UserRound,
  X,
} from 'lucide-react';
import { Link, useLocation } from 'wouter';
import { AccountReputationCard } from '../components/AccountReputationCard';
import {
  TERMINAL_CAMPAIGN_METRICS_WARN_AFTER_MS,
  MetricFreshness,
} from '../components/MetricFreshness';
import { ScrollConfirmation } from '../components/ScrollConfirmation';
import {
  CampaignStatus,
  type Campaign,
  type CampaignAuditEvent,
  type CampaignRecipientSummary,
  type CampaignListItem,
  type CreateCampaignInput,
  type ImportValidationJob,
  type ImportColumnTarget,
  type ImportValidationSummary,
  type ReferenceDateMeaning,
  type UpdateCampaignInput,
  getGetCampaignQueryKey,
  getGetCampaignRecipientSummaryQueryKey,
  getGetCampaignImportQueryKey,
  getGetAuthSessionQueryKey,
  getListCampaignsQueryKey,
  getGetSafetyModeQueryKey,
  getGetCampaignAuditQueryKey,
  getGetCampaignExclusionsQueryKey,
  useGetCampaignDefaults,
  useCreateCampaign,
  useCreateCampaignDraft,
  useClearCampaignRecipients,
  useDeleteCampaign,
  useGetCampaign,
  useGetCampaignRecipientSummary,
  useGetCampaignImport,
  useLookupCampaignImportMapping,
  useConfirmCampaignImport,
  useCancelCampaignImport,
  useListCampaigns,
  useGetSafetyMode,
  useGetCampaignAudit,
  useLogout,
  useRequestCampaignImportUploadUrl,
  useSendCampaignTest,
  useScheduleCampaign,
  usePauseCampaign,
  useResumeCampaign,
  useCancelCampaign,
  useUpdateCampaign,
  useValidateCampaignImport,
} from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  type EmailBlock,
  normalizeEmailBlocks,
  validateEmailBlockUrls,
  validateEmailButtonDestinations,
} from '@workspace/email-template';
import { EmailEditor } from '../components/EmailEditor';
import {
  CampaignExclusionPanel,
  CampaignMissingDateNotice,
  ImportDataQualityNotices,
  ResumeDiagnostics,
  auditExtraDescription,
  useCampaignExclusionOverview,
} from '../components/CampaignExclusionPanel';
import { CampaignEmailValidationPanel } from '../components/CampaignEmailValidationPanel';
import { CampaignCsvMappingPanel } from '../components/CampaignCsvMappingPanel';
import {
  inspectCampaignCsvHeader,
  suggestCampaignCsvMapping,
  type CampaignCsvImportTarget,
} from '../lib/campaign-csv-header';

export type SessionUser = { email: string } | null;

const statusLabels: Record<string, string> = {
  rascunho: 'Rascunho',
  agendada: 'Agendada',
  enviando: 'Enviando',
  pausada: 'Pausada',
  concluida: 'Concluída',
  cancelada: 'Cancelada',
};

const statusDescriptions: Record<string, string> = {
  rascunho: 'Metadados em preparação',
  agendada: 'Pronta para a janela definida',
  enviando: 'Operação em andamento',
  pausada: 'Aguardando uma decisão',
  concluida: 'Operação finalizada',
  cancelada: 'Operação cancelada',
};

const CAMPAIGN_TEST_REQUIRED_ABOVE_RECIPIENTS = 50;

function getErrorMessage(error: unknown, fallback: string) {
  if (error && typeof error === 'object') {
    const record = error as { error?: unknown; data?: unknown };
    if (typeof record.error === 'string') return record.error;
    if (record.data && typeof record.data === 'object' && 'error' in record.data) {
      const value = (record.data as { error?: unknown }).error;
      if (typeof value === 'string') return value;
    }
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function getDetailedFailureMessage(
  error: unknown,
  fallback: string,
  nextStep: string,
): string {
  const record = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : {};
  const data = record.data && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : {};
  const technical = data.technical_error && typeof data.technical_error === 'object'
    ? data.technical_error as Record<string, unknown>
    : null;
  const status = typeof record.status === 'number' ? record.status : null;
  const statusText = typeof record.statusText === 'string' ? record.statusText : '';
  const requestId = typeof data.request_id === 'string' ? data.request_id : null;
  const message = typeof data.error === 'string'
    ? data.error
    : error instanceof Error && error.message
      ? error.message
      : fallback;
  if (record.name === 'AbortError') {
    return `O envio foi interrompido antes de receber uma resposta HTTP (status indisponível). ${nextStep}`;
  }
  if (record.name === 'TypeError' && status == null) {
    return `A solicitação falhou sem resposta HTTP (possível falha de rede ou proxy). ${nextStep}`;
  }
  const technicalDetails = technical
    ? [
        technical.name,
        technical.message,
        technical.code,
        technical.details,
        technical.hint,
        technical.cause,
      ].filter((value): value is string => typeof value === 'string' && value.length > 0).join(' · ')
    : null;
  const responseText = typeof record.responseText === 'string' ? record.responseText.trim() : '';
  const httpStatus = status == null
    ? ''
    : ` (HTTP ${status}${statusText ? ` ${statusText}` : ''})`;
  const details = technicalDetails
    ? ` Causa técnica: ${technicalDetails}.`
    : responseText
      ? ` Resposta técnica: ${responseText}`
      : '';
  const reference = requestId ? ` Referência da requisição: ${requestId}.` : '';
  return `${message}${httpStatus}.${details}${reference} ${nextStep}`;
}

function formatNumber(value: number | null | undefined) {
  return new Intl.NumberFormat('pt-BR').format(value ?? 0);
}

function campaignTestRequirementMessage(importedRecipientCount: number) {
  return `Envie e confirme um teste bem-sucedido antes de agendar. O teste é obrigatório para ${formatNumber(importedRecipientCount)} destinatários importados.`;
}

function noEligibleRecipientsScheduleMessage(summary?: CampaignRecipientSummary) {
  const importedRecipientCount = summary?.total_na_lista ?? summary?.total ?? 0;
  if (importedRecipientCount === 0) {
    return 'A lista está vazia: 0 destinatários importados. Importe ao menos um destinatário antes de agendar.';
  }

  const importedLabel =
    importedRecipientCount === 1
      ? 'destinatário importado'
      : 'destinatários importados';
  const formatCount = (value: number | null | undefined, singular: string, plural: string) =>
    `${formatNumber(value)} ${value === 1 ? singular : plural}`;
  return `Há ${formatNumber(importedRecipientCount)} ${importedLabel}, mas nenhum está apto a receber: ${formatCount(summary?.permitidos_modo_teste, 'liberado', 'liberados')}, ${formatCount(summary?.bloqueados_modo_teste, 'bloqueado pelo modo de segurança', 'bloqueados pelo modo de segurança')} e ${formatCount(summary?.suprimidos_no_envio, 'suprimido', 'suprimidos')}.`;
}

function formatPercentage(value: number) {
  return `${value.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
}

export function campaignMetricFreshnessWarnAfterMs(
  status?: CampaignStatus,
): number | undefined {
  return status === CampaignStatus.concluida || status === CampaignStatus.cancelada
    ? TERMINAL_CAMPAIGN_METRICS_WARN_AFTER_MS
    : undefined;
}

export function reputationTone(percentual: number, limit: number) {
  if (percentual >= limit) {
    return {
      card: 'border-[#efc9ba] bg-[#fff0e9]',
      value: 'text-[#a64220]',
      badge: 'bg-[#bd4f26] text-[#fffaf6]',
      label: percentual > limit ? 'Acima do limite' : 'No limite',
    };
  }
  if (percentual >= limit / 2) {
    return {
      card: 'border-[#e8c56f] bg-[#fff7dc]',
      value: 'text-[#8a651c]',
      badge: 'bg-[#d5a42e] text-[#fffaf6]',
      label: 'Atenção',
    };
  }
  return {
    card: 'border-[#b9d9bc] bg-[#eef7ee]',
    value: 'text-[#3f7b46]',
    badge: 'bg-[#63a76f] text-[#fffaf6]',
    label: 'Dentro da faixa',
  };
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date).replace('.', '');
}

function formatLongDateTime(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const dateLabel = new Intl.DateTimeFormat('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  }).format(date);
  const timeLabel = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
  return `${dateLabel}, ${timeLabel}`;
}

function toDateTimeLocal(value: string | null | undefined) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 16);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function nullableNumber(value: string) {
  if (value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toServerDate(value: string) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

function toDateInput(value: string | null | undefined) {
  if (!value) return '';
  return value.slice(0, 10);
}

function validateEmailBlocks(blocks: EmailBlock[]) {
  for (const block of blocks) {
    if (block.type === 'image') {
      if (!block.src) return 'Envie uma imagem antes de salvar o bloco de imagem.';
      if (block.alt.length > 160) return 'O texto alternativo da imagem deve ter até 160 caracteres.';
    }
    if (block.type === 'button') {
      if (!block.label.trim()) return 'Informe o rótulo de todos os botões.';
      if (block.label.length > 120) return 'O rótulo do botão deve ter até 120 caracteres.';
    }
  }
  const urlIssues = validateEmailBlockUrls(blocks.map((block) => (
    block.type === 'image' && !block.href?.trim()
      ? { ...block, href: undefined }
      : block
  )));
  if (urlIssues.length > 0) return urlIssues.map((issue) => issue.message).join(' ');
  const buttonDestinationErrors = validateEmailButtonDestinations(blocks);
  if (buttonDestinationErrors.length > 0) {
    return buttonDestinationErrors.map((issue) => issue.message).join(' ');
  }
  return null;
}

function StatusPill({ status }: { status: string }) {
  return (
    <span className={`status-pill status-${status}`} data-testid={`status-campaign-${status}`}>
      <span className="status-dot" />
      {statusLabels[status] ?? status}
    </span>
  );
}

function AmoMark({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`flex items-center ${compact ? 'gap-2' : 'gap-3'}`} data-testid="brand-amoconecta">
      <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] bg-[#d7ef56] text-[#263044] shadow-[3px_3px_0_hsl(24_86%_50%)]">
        <span className="absolute h-3 w-3 rounded-full border-[3px] border-[#263044]" />
        <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[#e96527]" />
      </span>
      <span className="leading-none">
        <span className="block text-[17px] font-extrabold tracking-[-0.05em]">amo</span>
        <span className="block font-mono text-[9px] font-medium uppercase tracking-[0.17em] opacity-70">conecta</span>
      </span>
    </div>
  );
}

export function Shell({
  user,
  children,
  title,
  eyebrow,
  mobileNavOpen,
  setMobileNavOpen,
}: {
  user: SessionUser;
  children: ReactNode;
  title: string;
  eyebrow: string;
  mobileNavOpen: boolean;
  setMobileNavOpen: (open: boolean) => void;
}) {
  const logout = useLogout();
  const safetyModeQuery = useGetSafetyMode({
    query: { queryKey: getGetSafetyModeQueryKey() },
  });
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();

  const doLogout = () => {
    logout.mutate(undefined, {
      onSettled: () => {
        queryClient.clear();
        queryClient.setQueryData(getGetAuthSessionQueryKey(), { authenticated: false, user: null });
        setLocation('/login');
      },
    });
  };

  return (
    <div className="amo-noise min-h-[100dvh] bg-[#f5f0e8] text-[#263044]" data-testid="app-shell">
      <aside className={`fixed inset-y-0 left-0 z-30 flex w-[252px] flex-col bg-[#263044] px-5 py-6 text-[#fbf9f5] shadow-[12px_0_38px_rgba(38,48,68,.08)] transition-transform duration-300 md:translate-x-0 ${mobileNavOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="flex items-center justify-between px-2">
          <AmoMark />
          <button onClick={() => setMobileNavOpen(false)} className="focus-ring rounded-lg p-1 text-[#cbd0d4] md:hidden" data-testid="button-close-navigation" aria-label="Fechar menu">
            <X size={18} />
          </button>
        </div>
        <div className="mt-14 px-2">
          <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-[#aab2bd]">Espaço de trabalho</p>
          <nav className="mt-3">
            <Link href="/" onClick={() => setMobileNavOpen(false)} className="focus-ring flex items-center gap-3 rounded-xl bg-[#354157] px-3 py-3 text-sm font-bold text-[#fbf9f5]" data-testid="link-campaigns">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#d7ef56] text-[#263044]"><Mail size={15} /></span>
              Campanhas
            </Link>
    <Link
      href="/bi-exports"
      onClick={() => setMobileNavOpen(false)}
      className="focus-ring mt-2 flex items-center gap-3 rounded-xl px-3 py-3 text-sm font-semibold text-[#d0d7e2] hover:bg-[#354157]"
      data-testid="link-bi-exports"
    >
      Exportações BI
    </Link>
    <Link
      href="/settings"
      onClick={() => setMobileNavOpen(false)}
      className="focus-ring mt-2 flex items-center gap-3 rounded-xl px-3 py-3 text-sm font-semibold text-[#d0d7e2] hover:bg-[#354157]"
      data-testid="link-email-settings"
    >
      Identidade do e-mail
    </Link>
    <Link
      href="/team"
      onClick={() => setMobileNavOpen(false)}
      className="focus-ring mt-2 flex items-center gap-3 rounded-xl px-3 py-3 text-sm font-semibold text-[#d0d7e2] hover:bg-[#354157]"
      data-testid="link-team"
    >
      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#354157] text-[#d7ef56]"><UserRound size={15} /></span>
      Equipe
    </Link>
          </nav>
        </div>
        <div className="mt-auto rounded-2xl border border-[#3b475c] bg-[#2d3950] p-4">
          <div className="flex items-center gap-2 text-[#d7ef56]">
            <span className="h-2 w-2 rounded-full bg-[#d7ef56]" />
            <span className="font-mono text-[9px] uppercase tracking-[0.16em]">Sistema operacional</span>
          </div>
          <p className="mt-3 text-xs leading-5 text-[#c4cad2]">Metadados claros. Importações validadas. Decisões sem ruído.</p>
        </div>
        {logout.isError && <p className="mb-3 px-2 text-[10px] leading-4 text-[#f0a387]" data-testid="status-logout-error">Não foi possível sair. Tente novamente.</p>}
        <div className="mt-5 flex items-center justify-between border-t border-[#3b475c] px-2 pt-5">
          <div className="min-w-0">
            <p className="truncate text-xs font-bold text-[#fbf9f5]" data-testid="text-sidebar-email">{user?.email ?? 'Operação Amo'}</p>
            <p className="mt-1 font-mono text-[9px] uppercase tracking-[0.1em] text-[#9ca7b5]">Marketing</p>
          </div>
          <button onClick={doLogout} disabled={logout.isPending} className="focus-ring rounded-lg p-2 text-[#aab2bd] transition hover:bg-[#3b475c] hover:text-[#d7ef56] disabled:opacity-50" aria-label="Sair do AmoConecta" data-testid="button-logout">
            <LogOut size={16} />
          </button>
        </div>
      </aside>
      {mobileNavOpen && <button aria-label="Fechar menu" onClick={() => setMobileNavOpen(false)} className="fixed inset-0 z-20 bg-[#263044]/35 backdrop-blur-sm md:hidden" data-testid="button-dismiss-navigation" />}
      <div className="min-h-[100dvh] md:pl-[252px]">
        <header className="flex h-[76px] items-center justify-between border-b border-[#e6ded3] bg-[#f8f3ec]/90 px-5 backdrop-blur sm:px-8 md:px-10">
          <button onClick={() => setMobileNavOpen(true)} className="focus-ring rounded-lg p-2 text-[#263044] md:hidden" aria-label="Abrir menu" data-testid="button-open-navigation"><Menu size={20} /></button>
          <div className="hidden items-center gap-2 md:flex">
            <span className="h-2 w-2 rounded-full bg-[#d7ef56]" />
            <span className="font-mono text-[10px] uppercase tracking-[0.17em] text-[#777984]">Amo Ofertas <span className="px-1 text-[#d1c7b9]">/</span> Operação</span>
          </div>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden font-mono text-[10px] text-[#8c8b91] sm:block" data-testid="text-header-email">{user?.email}</span>
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#e96527] text-xs font-extrabold text-[#fbf9f5]" data-testid="avatar-operator">{user?.email?.slice(0, 1).toUpperCase() ?? 'A'}</div>
          </div>
        </header>
        <main className="mx-auto max-w-[1420px] px-5 pb-16 pt-10 sm:px-8 sm:pt-14 md:px-10">
          {safetyModeQuery.data?.message && (
            <div
              className="mb-7 flex items-start gap-3 rounded-2xl border border-[#e8c56f] bg-[#fff7dc] px-4 py-3 text-sm leading-6 text-[#74561c]"
              role="status"
              data-testid="status-safety-mode"
            >
              <ShieldCheck size={18} className="mt-1 shrink-0 text-[#b47b1c]" />
              <div>
                <strong className="font-bold">{safetyModeQuery.data.message}</strong>
                <p className="text-xs text-[#8a6b2c]">
                    Campanhas podem ser agendadas; no envio, somente os {formatNumber(safetyModeQuery.data.allowlist_count)} endereços da allowlist recebem a mensagem.
                </p>
              </div>
            </div>
          )}
          <div className="animate-rise-in mb-9 flex flex-col justify-between gap-6 border-b border-[#e1d8cc] pb-8 lg:flex-row lg:items-end">
            <div>
              <p className="section-kicker">{eyebrow}</p>
              <h1 className="mt-3 text-[2.7rem] font-extrabold leading-none tracking-[-0.075em] text-[#263044] sm:text-5xl" data-testid="text-page-title">{title}</h1>
            </div>
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2 rounded-full border border-[#ded5c8] bg-[#fbf9f5] px-3 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-[#7d7e87]" data-testid="status-workspace">
                <span className="h-1.5 w-1.5 rounded-full bg-[#63a76f]" /> ambiente ativo
              </div>
              <span className="hidden h-8 w-px bg-[#ddd3c6] sm:block" />
              <span className="hidden font-mono text-[10px] uppercase tracking-[0.12em] text-[#9b9897] sm:block">Fase 02</span>
            </div>
          </div>
          {children}
          <footer className="mt-10 flex flex-col justify-between gap-3 border-t border-[#e1d8cc] pt-5 text-[10px] text-[#a19c99] sm:flex-row">
            <span className="font-mono uppercase tracking-[0.1em]">AmoConecta · Fundação operacional</span>
            <span className="flex items-center gap-1.5"><ShieldCheck size={12} className="text-[#d35f2a]" /> Ambiente privado da operação</span>
          </footer>
        </main>
      </div>
    </div>
  );
}

function CampaignSkeleton() {
  return (
    <div className="panel overflow-hidden" data-testid="status-campaign-loading">
      <div className="hidden grid-cols-[2fr_1fr_1fr_1fr_1fr] gap-4 border-b border-[#eee7dc] bg-[#f7f2eb] px-6 py-4 md:grid">
        {Array.from({ length: 5 }).map((_, index) => <div key={index} className="skeleton h-2 rounded-full" />)}
      </div>
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="grid grid-cols-2 gap-4 border-b border-[#eee7dc] px-5 py-5 last:border-0 md:grid-cols-[2fr_1fr_1fr_1fr_1fr] md:px-6">
          <div className="skeleton h-4 w-40 rounded-full" /><div className="skeleton h-5 w-20 rounded-full" /><div className="skeleton h-3 w-16 rounded-full" /><div className="skeleton h-3 w-16 rounded-full" /><div className="skeleton h-3 w-24 rounded-full" />
        </div>
      ))}
    </div>
  );
}

function CampaignTable({ campaigns }: { campaigns: CampaignListItem[] }) {
  return (
    <div className="panel overflow-hidden" data-testid="campaign-list">
      <div className="hidden grid-cols-[2fr_1fr_.8fr_.8fr_.8fr_1.2fr] gap-4 border-b border-[#eee7dc] bg-[#f7f2eb] px-6 py-3 font-mono text-[9px] uppercase tracking-[0.14em] text-[#8b8d96] md:grid">
        <span>Campanha</span><span>Status</span><span>Destinatários</span><span>Enviados</span><span>Entregues</span><span>Próximo passo</span>
      </div>
      {campaigns.map((campaign) => (
        <Link href={`/campaigns/${campaign.id}`} key={campaign.id} className="grid grid-cols-2 gap-x-4 gap-y-3 border-b border-[#eee7dc] px-5 py-5 transition-colors last:border-0 hover:bg-[#f8f3ec] md:grid-cols-[2fr_1fr_.8fr_.8fr_.8fr_1.2fr] md:items-center md:px-6" data-testid={`row-campaign-${campaign.id}`}>
          <div className="min-w-0">
            <p className="truncate text-sm font-extrabold text-[#263044]" data-testid={`text-campaign-name-${campaign.id}`}>{campaign.nome}</p>
            <p className="mt-1 font-mono text-[9px] uppercase tracking-[0.08em] text-[#99959a]">Criada em {formatDate(campaign.criado_em)}</p>
            {campaign.criado_por_nome || campaign.criado_por_email ? <p className="mt-1 truncate text-[11px] font-semibold text-[#777984]" data-testid={`text-campaign-creator-${campaign.id}`}>Criada por {campaign.criado_por_nome ?? campaign.criado_por_email}{campaign.criado_por_nome && campaign.criado_por_email ? ` · ${campaign.criado_por_email}` : ''}</p> : null}
            <MetricFreshness calculadoEm={campaign.metricas_calculadas_em} warnAfterMs={campaignMetricFreshnessWarnAfterMs(campaign.status)} testId={`status-campaign-metrics-${campaign.id}`} />
          </div>
          <div><StatusPill status={campaign.status} /></div>
          <div><span className="text-sm font-bold tabular-nums text-[#263044]">{campaign.destinatarios_total == null ? '—' : formatNumber(campaign.destinatarios_total)}</span><span className="mt-1 block font-mono text-[9px] uppercase text-[#aaa3a1] md:hidden">destinatários</span></div>
          <div><span className="text-sm font-bold tabular-nums text-[#42495b]">{campaign.enviados == null ? '—' : formatNumber(campaign.enviados)}</span><span className="mt-1 block font-mono text-[9px] uppercase text-[#aaa3a1] md:hidden">enviados</span></div>
          <div><span className="text-sm font-bold tabular-nums text-[#42495b]">{campaign.entregues == null ? '—' : formatNumber(campaign.entregues)}</span><span className="mt-1 block font-mono text-[9px] uppercase text-[#aaa3a1] md:hidden">entregues</span></div>
          <div className="col-span-2 border-t border-[#f0e9e0] pt-3 md:col-span-1 md:border-0 md:pt-0">
            <span className="flex items-center gap-2 text-xs font-semibold text-[#6d7180]"><Clock3 size={13} className="text-[#d35f2a]" /> {campaign.agendada_para ? formatDate(campaign.agendada_para) : 'Sem agendamento'}</span>
          </div>
        </Link>
      ))}
    </div>
  );
}

function EmptyCampaigns() {
  return (
    <div className="panel relative overflow-hidden px-6 py-16 text-center sm:px-10 sm:py-24" data-testid="empty-campaigns">
      <div className="absolute left-1/2 top-0 h-1 w-24 -translate-x-1/2 bg-[#d7ef56]" />
      <div className="relative mx-auto flex h-20 w-20 items-center justify-center rounded-[26px] border border-[#e4daca] bg-[#f5efe7] text-[#d35f2a] shadow-[8px_8px_0_#f0e3d2]">
        <Inbox size={33} strokeWidth={1.5} /><span className="absolute -right-1 -top-1 h-3 w-3 rounded-full border-2 border-[#fbf9f5] bg-[#d7ef56]" />
      </div>
      <p className="mt-9 section-kicker">Primeira operação</p>
      <h2 className="mt-3 text-2xl font-extrabold tracking-[-0.05em] text-[#263044] sm:text-[2rem]">Comece pela mensagem certa.</h2>
      <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-[#747783]">Crie a campanha, confirme seus metadados e depois valide a base de destinatários antes de qualquer decisão de envio.</p>
      <div className="mx-auto mt-10 flex max-w-md items-center justify-center gap-3 border-t border-[#eee6db] pt-6 text-[10px] uppercase tracking-[0.13em] text-[#99959a]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#d7ef56]" /> Clareza primeiro <span className="h-1.5 w-1.5 rounded-full bg-[#e96527]" /> Envio depois
      </div>
    </div>
  );
}

export function CampaignsPage({ user }: { user: SessionUser }) {
  const campaignsQuery = useListCampaigns({ query: { queryKey: getListCampaignsQueryKey() } });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const campaigns = campaignsQuery.data ?? [];
  const countsKnown = campaignsQuery.data != null;
  const counts = useMemo(() => ({
    total: campaigns.length,
    scheduled: campaigns.filter((campaign) => campaign.status === CampaignStatus.agendada).length,
    drafts: campaigns.filter((campaign) => campaign.status === CampaignStatus.rascunho).length,
  }), [campaigns]);

  return (
    <Shell user={user} title="Campanhas" eyebrow="Visão geral" mobileNavOpen={mobileNavOpen} setMobileNavOpen={setMobileNavOpen}>
      <div className="animate-rise-in-delay">
        <div className="mb-8 grid gap-3 sm:grid-cols-3">
          <div className="panel p-4"><span className="section-kicker">No espaço</span><strong className="mt-3 block text-3xl font-extrabold tracking-[-.07em] text-[#263044]" data-testid="text-campaign-count">{countsKnown ? formatNumber(counts.total) : '—'}</strong><span className="mt-1 block text-xs text-[#7d7e87]">campanhas registradas</span></div>
          <div className="panel p-4"><span className="section-kicker">Em preparação</span><strong className="mt-3 block text-3xl font-extrabold tracking-[-.07em] text-[#263044]" data-testid="text-draft-count">{countsKnown ? formatNumber(counts.drafts) : '—'}</strong><span className="mt-1 block text-xs text-[#7d7e87]">rascunhos em aberto</span></div>
          <div className="panel p-4"><span className="section-kicker">Próxima janela</span><strong className="mt-3 block text-3xl font-extrabold tracking-[-.07em] text-[#263044]" data-testid="text-scheduled-count">{countsKnown ? formatNumber(counts.scheduled) : '—'}</strong><span className="mt-1 block text-xs text-[#7d7e87]">campanhas agendadas</span></div>
        </div>
        <div className="mb-8">
          <AccountReputationCard />
        </div>
        <div className="mb-5 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
          <div><h2 className="text-lg font-extrabold tracking-[-0.03em] text-[#263044]">Todas as campanhas</h2><p className="mt-1 text-xs text-[#85858b]">O ponto de partida para cada importação validada.</p></div>
          <Link href="/campaigns/new" className="action-button action-button-primary" data-testid="link-new-campaign"><span className="text-lg leading-none">+</span> Nova campanha <ArrowRight size={15} /></Link>
        </div>
        {campaignsQuery.isLoading ? <CampaignSkeleton /> : campaignsQuery.isError ? (
          <div className="rounded-2xl border border-[#efc9ba] bg-[#fff0e9] px-6 py-14 text-center" data-testid="status-campaign-error">
            <CircleAlert className="mx-auto text-[#bd4f26]" size={24} /><h3 className="mt-4 font-bold text-[#8e3a20]">A lista não carregou.</h3><p className="mt-2 text-sm text-[#a65d46]">Não conseguimos consultar suas campanhas agora.</p>
            <button onClick={() => campaignsQuery.refetch()} className="action-button action-button-primary mt-5" data-testid="button-campaigns-retry"><RefreshCw size={14} /> Tentar novamente</button>
          </div>
        ) : campaigns.length === 0 ? <EmptyCampaigns /> : <CampaignTable campaigns={campaigns} />}
        <div className="mt-5 flex items-center gap-2 font-mono text-[9px] uppercase tracking-[.12em] text-[#969298]"><ShieldCheck size={13} className="text-[#d35f2a]" /> A lista é atualizada ao entrar e após cada alteração.</div>
      </div>
    </Shell>
  );
}

type CampaignFormValues = {
  nome: string;
  assunto: string;
  preheader: string;
  assunto_lembrete: string;
  remetente_nome: string;
  remetente_email: string;
  reply_to: string;
  valor_credito: string;
  validade_credito: string;
  teto_hora: string;
  teto_dia: string;
  janela_envio_inicio: string;
  janela_envio_fim: string;
  agendada_para: string;
  lembrete_horas: string;
  corpo: EmailBlock[];
  corpo_lembrete: EmailBlock[];
  incluir_desengajados: boolean;
};

function blankCampaign(
  senderEmail = '',
  senderName = '',
  replyTo = '',
  hourCap = '100',
  dayCap = '1000',
): CampaignFormValues {
  return {
    nome: '',
    assunto: '',
    preheader: '',
    assunto_lembrete: '',
    remetente_nome: senderName,
    remetente_email: senderEmail,
    reply_to: replyTo,
    valor_credito: '',
    validade_credito: '',
    teto_hora: hourCap,
    teto_dia: dayCap,
    janela_envio_inicio: '09:00',
    janela_envio_fim: '20:00',
    agendada_para: '',
    lembrete_horas: '48',
    corpo: [],
    corpo_lembrete: [],
    incluir_desengajados: false,
  };
}

function campaignToForm(
  campaign?: Campaign,
  senderEmail = '',
  senderName = '',
  replyTo = '',
  hourCap = '100',
  dayCap = '1000',
): CampaignFormValues {
  if (!campaign) return blankCampaign(senderEmail, senderName, replyTo, hourCap, dayCap);
  return {
    nome: campaign.nome,
    assunto: campaign.assunto,
    preheader: campaign.preheader ?? '',
    assunto_lembrete: campaign.assunto_lembrete ?? '',
    remetente_nome: campaign.remetente_nome,
    remetente_email: campaign.remetente_email,
    reply_to: campaign.reply_to ?? replyTo,
    valor_credito: campaign.valor_credito == null ? '' : String(campaign.valor_credito),
    validade_credito: toDateInput(campaign.validade_credito),
    teto_hora: campaign.teto_hora == null ? '' : String(campaign.teto_hora),
    teto_dia: campaign.teto_dia == null ? '' : String(campaign.teto_dia),
    janela_envio_inicio: campaign.janela_envio_inicio?.slice(0, 5) ?? '09:00',
    janela_envio_fim: campaign.janela_envio_fim?.slice(0, 5) ?? '20:00',
    agendada_para: toDateTimeLocal(campaign.agendada_para),
    lembrete_horas: String(campaign.lembrete_horas ?? 48),
    corpo: normalizeEmailBlocks(campaign.corpo),
    corpo_lembrete: normalizeEmailBlocks(campaign.corpo_lembrete ?? []),
    incluir_desengajados: campaign.incluir_desengajados,
  };
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div><label className="field-label">{label}</label>{children}{hint && <p className="field-hint">{hint}</p>}</div>;
}

function campaignContentIsLocked(status?: string): boolean {
  return status === 'agendada' || status === 'enviando' || status === 'pausada' || status === 'cancelada';
}

export function campaignCancelSuccessMessage(status?: string): string {
  if (status === 'rascunho') {
    return 'Nenhum e-mail havia sido enviado. A campanha voltou para rascunho e pode ser ajustada e agendada novamente.';
  }
  if (status === 'cancelada') {
    return 'Já houve envio. A campanha permanece cancelada em estado terminal; um lote que já estava em processamento pode concluir. Crie uma nova campanha para enviar novamente.';
  }
  return 'O estado da campanha foi atualizado.';
}

function blocksForUrlValidation(blocks: EmailBlock[]) {
  return blocks.map((block) => (
    block.type === 'image' && !block.href?.trim()
      ? { ...block, href: undefined }
      : block
  ));
}

function urlErrorsForBlocks(blocks: EmailBlock[]) {
  return validateEmailBlockUrls(blocksForUrlValidation(blocks));
}

function reminderState(subject: string, blocks: EmailBlock[], mainSubject: string) {
  const normalizedSubject = subject.trim().toLocaleLowerCase('pt-BR');
  const normalizedMainSubject = mainSubject.trim().toLocaleLowerCase('pt-BR');
  const hasSubject = Boolean(subject.trim());
  const hasBody = blocks.length > 0;
  const hasAny = hasSubject || hasBody;
  const distinct = hasSubject && normalizedSubject !== normalizedMainSubject;
  return {
    hasAny,
    complete: hasSubject && hasBody && distinct,
    incomplete: hasAny && !(hasSubject && hasBody && distinct),
    distinct,
  };
}

function useUnsavedChangesGuard(isDirty: boolean) {
  const dirtyRef = useRef(isDirty);
  const currentUrlRef = useRef('');
  const pendingRef = useRef<{ target: HTMLElement; kind: 'click' | 'history' } | null>(null);
  const [pending, setPending] = useState<{ target: HTMLElement; kind: 'click' | 'history' } | null>(null);
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    dirtyRef.current = isDirty;
    if (!isDirty) {
      pendingRef.current = null;
      setPending(null);
    }
  }, [isDirty]);

  useEffect(() => {
    setPortalHost(null);
    if (!pending) return;
    const host = document.createElement('div');
    host.className = 'basis-full min-w-0';
    if (pending.target === document.body) {
      document.body.appendChild(host);
    } else {
      pending.target.insertAdjacentElement('afterend', host);
    }
    setPortalHost(host);
    return () => {
      host.remove();
    };
  }, [pending]);

  useEffect(() => {
    if (!isDirty) return;
    currentUrlRef.current = window.location.href;
    const askBeforeLeaving = (target: HTMLElement, kind: 'click' | 'history') => {
      if (pendingRef.current) return;
      const next = { target, kind };
      pendingRef.current = next;
      setPending(next);
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onClickCapture = (event: MouseEvent) => {
      if (!dirtyRef.current) return;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const logout = target?.closest<HTMLElement>('[data-testid="button-logout"]');
      const anchor = target?.closest<HTMLAnchorElement>('a[href]');
      if (!logout && (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download'))) return;
      if (anchor) {
        const destination = new URL(anchor.href, window.location.href);
        if (
          destination.origin === window.location.origin &&
          `${destination.pathname}${destination.search}${destination.hash}` ===
            `${window.location.pathname}${window.location.search}${window.location.hash}`
        ) return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      askBeforeLeaving((anchor ?? logout) as HTMLElement, 'click');
    };
    const onPopState = (event: PopStateEvent) => {
      if (!dirtyRef.current) {
        currentUrlRef.current = window.location.href;
        return;
      }
      event.stopImmediatePropagation();
      window.history.pushState(window.history.state, '', currentUrlRef.current);
      const saveButton = document.querySelector<HTMLElement>(
        '[data-testid="button-save-campaign"], [data-testid="button-save-unsaved"]',
      );
      askBeforeLeaving(saveButton ?? document.body, 'history');
    };

    document.addEventListener('click', onClickCapture, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('popstate', onPopState, true);
    return () => {
      document.removeEventListener('click', onClickCapture, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('popstate', onPopState, true);
      pendingRef.current = null;
    };
  }, [isDirty]);

  if (!pending || !portalHost) return null;
  return createPortal(
    <ScrollConfirmation className="w-full basis-full">
      <div className="rounded-xl border-2 border-[#e8c56f] bg-[#fff9e9] px-4 py-3 text-xs leading-5 text-[#74561c]" role="alertdialog" aria-labelledby="unsaved-navigation-title" data-testid="dialog-unsaved-navigation">
        <p id="unsaved-navigation-title" className="font-extrabold">Há alterações não salvas.</p>
        <p className="mt-1">Deseja sair sem salvá-las? As alterações desta tela serão perdidas.</p>
        <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" onClick={() => { pendingRef.current = null; setPending(null); }} className="action-button action-button-secondary" data-testid="button-cancel-unsaved-navigation">Continuar editando</button>
          <button type="button" onClick={() => {
            const next = pendingRef.current;
            pendingRef.current = null;
            setPending(null);
            dirtyRef.current = false;
            if (next?.kind === 'history') window.history.back();
            else next?.target.click();
          }} className="action-button action-button-danger" data-testid="button-confirm-unsaved-navigation">Sair sem salvar</button>
        </div>
      </div>
    </ScrollConfirmation>,
    portalHost,
  );
}

function CampaignForm({
  campaign,
  draftId,
  onSaved,
  onSendTest,
  testPending,
  testError,
  testSent,
  onSchedule,
  schedulePending,
  onPause,
  onResume,
  transitionPending = false,
  operationError,
  operationSuccess,
  onClearOperationMessage,
  scheduleConfirmationPanel,
  resumeConfirmationPanel,
  sendQuotaPanel,
  recipientSection,
  onCancel,
  cancelPending = false,
  campaignHasSentMessages = null,
  recipientsLoading = false,
}: {
  campaign?: Campaign;
  draftId?: string;
  onSaved: (campaign: Campaign) => void;
  onSendTest?: () => void;
  testPending?: boolean;
  testError?: string | null;
  testSent?: boolean;
  onSchedule?: (campaign: Campaign) => void;
  schedulePending?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  transitionPending?: boolean;
  operationError?: string | null;
  operationSuccess?: string | null;
  onClearOperationMessage?: () => void;
  scheduleConfirmationPanel?: ReactNode;
  resumeConfirmationPanel?: ReactNode;
  sendQuotaPanel?: ReactNode;
  recipientSection?: ReactNode;
  onCancel?: () => void;
  cancelPending?: boolean;
  campaignHasSentMessages?: boolean | null;
  recipientsLoading?: boolean;
}) {
  const create = useCreateCampaign();
  const update = useUpdateCampaign();
  const defaultsQuery = useGetCampaignDefaults();
  const form = useForm<CampaignFormValues>({
    defaultValues: campaignToForm(
      campaign,
      defaultsQuery.data?.remetente_email,
      defaultsQuery.data?.remetente_nome,
      defaultsQuery.data?.reply_to ?? '',
      defaultsQuery.data?.teto_hora == null ? '100' : String(defaultsQuery.data.teto_hora),
      defaultsQuery.data?.teto_dia == null ? '1000' : String(defaultsQuery.data.teto_dia),
    ),
  });
  const [reminderEditorOpen, setReminderEditorOpen] = useState(Boolean(campaign?.assunto_lembrete || campaign?.corpo_lembrete?.length));
  const saveLabel = campaign ? 'Salvar alterações' : draftId ? 'Salvar rascunho' : 'Criar campanha';
  const contentLocked = campaignContentIsLocked(campaign?.status);
  const emailBlocks = form.watch('corpo');
  const reminderBlocks = form.watch('corpo_lembrete');
  const buttonHrefErrors = useMemo(
    () => new Map(
      validateEmailButtonDestinations(emailBlocks).map((issue) => [issue.blockId, issue.message] as const),
    ),
    [emailBlocks],
  );
  const reminderButtonHrefErrors = useMemo(
    () => new Map(
      validateEmailButtonDestinations(reminderBlocks).map((issue) => [issue.blockId, issue.message] as const),
    ),
    [reminderBlocks],
  );
  const blockUrlErrors = useMemo(
    () => new Map(urlErrorsForBlocks(emailBlocks).map((issue) => [`${issue.blockId}:${issue.field}`, issue.message] as const)),
    [emailBlocks],
  );
  const reminderBlockUrlErrors = useMemo(
    () => new Map(urlErrorsForBlocks(reminderBlocks).map((issue) => [`${issue.blockId}:${issue.field}`, issue.message] as const)),
    [reminderBlocks],
  );
  const emailSubject = form.watch('assunto');
  const reminderSubject = form.watch('assunto_lembrete');
  const includeDisengaged = form.watch('incluir_desengajados');
  const preheader = form.watch('preheader');
  const scheduledAt = form.watch('agendada_para');
  const scheduledAtLongLabel = formatLongDateTime(scheduledAt);
  const isDirty = form.formState.isDirty;
  const currentReminderState = reminderState(reminderSubject, reminderBlocks, emailSubject);
  const buttonColor = campaign?.cor_botao_snapshot ?? defaultsQuery.data?.cor_botao_email ?? '#e96527';
  const unsavedNavigationConfirmation = useUnsavedChangesGuard(isDirty);
  const [uploadingBlockIds, setUploadingBlockIds] = useState<Set<string>>(() => new Set());
  const isUploadPending = uploadingBlockIds.size > 0;

  const handleUploadingChange = (blockId: string, uploading: boolean) => {
    setUploadingBlockIds((current) => {
      const next = new Set(current);
      if (uploading) {
        next.add(blockId);
      } else {
        next.delete(blockId);
      }
      return next;
    });
  };

  useEffect(() => {
    if (form.formState.isDirty) return;
    form.reset(campaignToForm(
      campaign,
      defaultsQuery.data?.remetente_email,
      defaultsQuery.data?.remetente_nome,
      defaultsQuery.data?.reply_to ?? '',
      defaultsQuery.data?.teto_hora == null ? '100' : String(defaultsQuery.data.teto_hora),
      defaultsQuery.data?.teto_dia == null ? '1000' : String(defaultsQuery.data.teto_dia),
    ));
    setReminderEditorOpen(Boolean(campaign?.assunto_lembrete || campaign?.corpo_lembrete?.length));
  }, [
    campaign,
    defaultsQuery.data?.remetente_email,
    defaultsQuery.data?.remetente_nome,
    defaultsQuery.data?.reply_to,
    defaultsQuery.data?.teto_hora,
    defaultsQuery.data?.teto_dia,
    form,
  ]);

  useEffect(() => {
    const subscription = form.watch((_values, event) => {
      if (event.type === 'change') onClearOperationMessage?.();
    });
    return () => subscription.unsubscribe();
  }, [form.watch, onClearOperationMessage]);

  const validateValues = (values: CampaignFormValues) => {
    if (isUploadPending) {
      form.setError('corpo', { type: 'upload', message: 'Aguarde o término do upload das imagens antes de salvar.' });
      return false;
    }
    if (!values.nome.trim() || !values.assunto.trim() || !values.remetente_nome.trim() || !values.remetente_email.trim()) {
      const missingField: keyof CampaignFormValues = !values.nome.trim()
        ? 'nome'
        : !values.assunto.trim()
          ? 'assunto'
          : !values.remetente_nome.trim()
            ? 'remetente_nome'
            : 'remetente_email';
      form.setError(missingField, { message: 'Campo obrigatório.' });
      return false;
    }
    const contentError = validateEmailBlocks(values.corpo);
    if (contentError) {
      form.setError('corpo', { type: 'validate', message: contentError });
      return false;
    }
    const reminderContentError = validateEmailBlocks(values.corpo_lembrete);
    if (reminderContentError) {
      form.setError('corpo_lembrete', { type: 'validate', message: reminderContentError });
      return false;
    }
    const reminder = reminderState(values.assunto_lembrete, values.corpo_lembrete, values.assunto);
    const reminderHours = Number(values.lembrete_horas);
    if (reminder.complete && (!Number.isFinite(reminderHours) || reminderHours < 24 || reminderHours > 168)) {
      form.setError('lembrete_horas', { type: 'validate', message: 'O lembrete precisa ficar entre 24 e 168 horas.' });
      return false;
    }
    if (
      !values.janela_envio_inicio ||
      !values.janela_envio_fim ||
      values.janela_envio_inicio >= values.janela_envio_fim
    ) {
      form.setError('janela_envio_fim', {
        type: 'validate',
        message: 'O fim precisa ser posterior ao início; configure ao menos um minuto de janela.',
      });
      return false;
    }
    return true;
  };

  const makePayload = (values: CampaignFormValues) => {
    const corpo = values.corpo.map((block) => (
      block.type === 'image' && !block.href?.trim()
        ? { ...block, href: undefined }
        : block
    ));
    const corpoLembrete = values.corpo_lembrete.map((block) => (
      block.type === 'image' && !block.href?.trim()
        ? { ...block, href: undefined }
        : block
    ));
    const payload = {
      nome: values.nome.trim(),
      assunto: values.assunto.trim(),
      preheader: values.preheader.trim() || null,
      assunto_lembrete: values.assunto_lembrete.trim() || null,
      remetente_nome: values.remetente_nome.trim(),
      remetente_email: values.remetente_email.trim(),
      reply_to: values.reply_to.trim() || null,
      valor_credito: nullableNumber(values.valor_credito),
      validade_credito: values.validade_credito.trim() || null,
      teto_hora: nullableNumber(values.teto_hora) ?? 100,
      teto_dia: nullableNumber(values.teto_dia) ?? 1000,
      janela_envio_inicio: values.janela_envio_inicio,
      janela_envio_fim: values.janela_envio_fim,
      agendada_para: toServerDate(values.agendada_para),
      lembrete_horas: Math.min(168, Math.max(24, Number(values.lembrete_horas) || 48)),
      corpo,
      corpo_lembrete: corpoLembrete.length > 0 ? corpoLembrete : null,
      incluir_desengajados: values.incluir_desengajados,
    };
    return payload;
  };

  const persistValues = async (values: CampaignFormValues) => {
    const payload = makePayload(values);
    const existingCampaignId = campaign?.id ?? draftId;
    const saved = existingCampaignId
      ? await update.mutateAsync({ campaignId: existingCampaignId, data: payload as UpdateCampaignInput })
      : await create.mutateAsync({ data: payload as CreateCampaignInput });
    form.reset(campaignToForm(
      saved,
      defaultsQuery.data?.remetente_email,
      defaultsQuery.data?.remetente_nome,
      defaultsQuery.data?.reply_to ?? '',
      defaultsQuery.data?.teto_hora == null ? '100' : String(defaultsQuery.data.teto_hora),
      defaultsQuery.data?.teto_dia == null ? '1000' : String(defaultsQuery.data.teto_dia),
    ));
    setReminderEditorOpen(Boolean(saved.assunto_lembrete || saved.corpo_lembrete?.length));
    onSaved(saved);
    return saved;
  };

  const submit = async (values: CampaignFormValues) => {
    if (!validateValues(values)) return;
    onClearOperationMessage?.();
    try {
      await persistValues(values);
    } catch {
      // The mutation retains its error for the inline save error below.
    }
  };

  const requestSchedule = async () => {
    if (!campaign || !onSchedule) return;
    onClearOperationMessage?.();
    const values = form.getValues();
    if (!validateValues(values)) return;
    try {
      const latestCampaign = isDirty ? await persistValues(values) : campaign;
      onSchedule(latestCampaign);
    } catch {
      // The mutation retains its error for the inline save error below.
    }
  };

  const isPending = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  return (
    <form onSubmit={form.handleSubmit(submit)} className="space-y-5" noValidate data-testid="form-campaign">
      {isDirty && (
        <div className="sticky top-2 z-30 flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-[#d35f2a] bg-[#fff8ef] px-4 py-3 shadow-[0_12px_28px_rgba(38,48,68,.16)]" role="status" data-testid="status-unsaved-changes">
          <div className="flex items-center gap-2 text-sm font-extrabold text-[#8e3a20]"><CircleAlert size={17} /> Alterações não salvas</div>
          <button type="submit" disabled={isPending || isUploadPending} className="action-button action-button-primary !min-h-10 !px-4" data-testid="button-save-unsaved">
            {isPending ? <><LoaderCircle size={15} className="animate-spin" /> Salvando...</> : <><Save size={15} /> Salvar alterações</>}
          </button>
        </div>
      )}
       <section className="panel p-5 sm:p-7">
        <div className="mb-6 flex items-start justify-between gap-4"><div><p className="section-kicker">01 · Identidade</p><h2 className="mt-2 text-lg font-extrabold tracking-[-.04em] text-[#263044]">Como esta campanha será reconhecida?</h2></div><span className="font-mono text-[9px] uppercase tracking-[.12em] text-[#aaa3a1]">Obrigatório</span></div>
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Nome interno"><input {...form.register('nome')} className="field-control" placeholder="Ex.: Ofertas de sexta — eletrônicos" data-testid="input-campaign-name" /></Field>
            <Field label="Assunto principal"><input {...form.register('assunto')} disabled={contentLocked} className="field-control disabled:cursor-not-allowed disabled:bg-[#f3eee7]" placeholder="Ex.: As melhores ofertas chegaram" data-testid="input-campaign-subject" /></Field>
            <div className="md:col-span-2"><Field label="Prévia na caixa de entrada" hint="Opcional. Resumo curto exibido ao lado do assunto em alguns clientes de e-mail."><input {...form.register('preheader')} disabled={contentLocked} maxLength={100} className="field-control disabled:cursor-not-allowed disabled:bg-[#f3eee7]" placeholder="Ex.: Aproveite as ofertas escolhidas para você" data-testid="input-campaign-preheader" /><p className="mt-1 text-right font-mono text-[10px] text-[#99959a]">{(preheader?.length ?? 0)}/100</p></Field></div>
        </div>
        {form.formState.errors.nome && <p className="mt-4 flex items-center gap-2 text-xs font-bold text-[#bd4f26]" data-testid="error-campaign-form"><CircleAlert size={14} /> {form.formState.errors.nome.message}</p>}
      </section>

      {recipientSection}

      <section className="panel p-5 sm:p-7">
        <div className="mb-6"><p className="section-kicker">03 · Remetente</p><h2 className="mt-2 text-lg font-extrabold tracking-[-.04em] text-[#263044]">De quem a mensagem chega?</h2></div>
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Nome do remetente"><div className="relative"><UserRound size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#92939a]" /><input {...form.register('remetente_nome')} disabled={contentLocked} className="field-control pl-10 disabled:cursor-not-allowed disabled:bg-[#f3eee7]" placeholder="Amo Ofertas" data-testid="input-sender-name" /></div></Field>
           <Field label="E-mail do remetente" hint="Somente endereços do domínio verificado marketing.amo.delivery."><div className="relative"><Mail size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#92939a]" /><input {...form.register('remetente_email')} type="email" readOnly aria-readonly="true" className="field-control bg-[#f3eee7] pl-10 text-[#6d7180]" placeholder="Carregando remetente seguro…" data-testid="input-sender-email" /></div>{form.formState.errors.remetente_email && <p className="mt-2 text-xs font-bold text-[#bd4f26]" data-testid="error-sender-email">{form.formState.errors.remetente_email.message}</p>}</Field>
           <Field label="Reply-To" hint="Opcional. Sem este campo, as respostas vão para o endereço From da campanha."><div className="relative"><Mail size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#92939a]" /><input {...form.register('reply_to')} disabled={contentLocked} type="email" className="field-control pl-10 disabled:cursor-not-allowed disabled:bg-[#f3eee7]" placeholder="opcional — usa o remetente" data-testid="input-reply-to" /></div>{form.formState.errors.reply_to && <p className="mt-2 text-xs font-bold text-[#bd4f26]" data-testid="error-reply-to">{form.formState.errors.reply_to.message}</p>}</Field>
        </div>
      </section>

      <section className="panel p-5 sm:p-7">
        <div className="mb-6"><p className="section-kicker">04 · Crédito</p><h2 className="mt-2 text-lg font-extrabold tracking-[-.04em] text-[#263044]">Qual é o valor e até quando vale?</h2></div>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label="Valor do crédito" hint="Use o valor numérico em reais."><input {...form.register('valor_credito')} inputMode="decimal" className="field-control" placeholder="0,00" data-testid="input-credit-value" /></Field>
          <Field label="Validade do crédito" hint="Data limite do crédito."><input {...form.register('validade_credito')} type="date" className="field-control" data-testid="input-credit-expiry" /></Field>
        </div>
      </section>

      <div className="space-y-5" data-testid="campaign-email-content-block">
      <EmailEditor
        blocks={emailBlocks}
        buttonHrefErrors={buttonHrefErrors}
         blockUrlErrors={blockUrlErrors}
        onChange={(blocks) => form.setValue('corpo', blocks, { shouldDirty: true })}
        campaignId={campaign?.id ?? draftId}
        subject={emailSubject}
         buttonColor={buttonColor}
         previewBlocks={reminderEditorOpen ? reminderBlocks : undefined}
         previewSubject={reminderEditorOpen ? reminderSubject : undefined}
         contentKind="main"
         valorCredito={nullableNumber(form.watch('valor_credito'))}
         validadeCredito={form.watch('validade_credito') || null}
         disabled={contentLocked}
        onUploadingChange={handleUploadingChange}
        onSendTest={onSendTest}
        testPending={testPending}
        testError={testError}
        testSent={testSent}
         testDisabledReason={isDirty ? 'Salve as alterações antes de enviar o teste.' : null}
      />
      <p className="rounded-xl border border-[#d8e5dd] bg-[#f1f7f5] px-4 py-3 text-xs leading-5 text-[#426c65]">O destino de cada chamada é definido diretamente no bloco de botão do e-mail. Esse é o único endereço usado no link enviado.</p>
       <section className="panel p-5 sm:p-7" data-testid="panel-campaign-reminder">
         <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
           <div>
              <p className="section-kicker">Complemento · Lembrete opcional</p>
             <h2 className="mt-2 text-lg font-extrabold tracking-[-.04em] text-[#263044]">Uma segunda chance, sem ambiguidade.</h2>
             <p className="mt-2 max-w-2xl text-sm leading-6 text-[#747783]">Adicione uma mensagem de lembrete apenas quando ela tiver assunto diferente e corpo próprio. Limpe os dois campos para remover o lembrete.</p>
           </div>
           {reminderEditorOpen ? (
             <button type="button" disabled={contentLocked} onClick={() => { form.setValue('assunto_lembrete', '', { shouldDirty: true }); form.setValue('corpo_lembrete', [], { shouldDirty: true }); setReminderEditorOpen(false); }} className="action-button action-button-secondary shrink-0 !text-[#a64220] disabled:cursor-not-allowed disabled:opacity-50" data-testid="button-remove-reminder"><Trash2 size={14} /> Remover lembrete</button>
           ) : (
             <button type="button" disabled={contentLocked} onClick={() => setReminderEditorOpen(true)} className="action-button action-button-secondary shrink-0 disabled:cursor-not-allowed disabled:opacity-50" data-testid="button-add-reminder"><Plus size={14} /> Adicionar lembrete</button>
           )}
         </div>
         {reminderEditorOpen && (
           <div className="mt-6 space-y-5 border-t border-[#eee7dc] pt-6">
             <Field label="Assunto do lembrete" hint="Precisa ser diferente do assunto principal.">
               <input {...form.register('assunto_lembrete')} disabled={contentLocked} className="field-control disabled:cursor-not-allowed disabled:bg-[#f3eee7]" placeholder="Ex.: Você ainda pode aproveitar estas ofertas" data-testid="input-campaign-reminder-subject" />
             </Field>
             {currentReminderState.incomplete ? (
               <div className="flex items-start gap-2 rounded-xl border border-[#e8c56f] bg-[#fff7dc] px-4 py-3 text-xs leading-5 text-[#74561c]" role="status" data-testid="status-reminder-incomplete">
                 <CircleAlert size={15} className="mt-0.5 shrink-0" />
                 <span>Incompleto: informe um assunto diferente e adicione pelo menos um bloco ao corpo do lembrete. Enquanto estiver assim, o agendamento fica bloqueado.</span>
               </div>
             ) : (
               <div className="flex items-center gap-2 rounded-xl border border-[#b9d9bc] bg-[#eef7ee] px-4 py-3 text-xs font-semibold text-[#3f7b46]" role="status" data-testid="status-reminder-ready"><CheckCircle2 size={15} /> Lembrete pronto para revisão.</div>
             )}
             <EmailEditor
               blocks={reminderBlocks}
               buttonHrefErrors={reminderButtonHrefErrors}
               blockUrlErrors={reminderBlockUrlErrors}
               onChange={(blocks) => form.setValue('corpo_lembrete', blocks, { shouldDirty: true })}
               campaignId={campaign?.id ?? draftId}
               subject={reminderSubject}
               previewBlocks={emailBlocks}
               previewSubject={emailSubject}
               contentKind="reminder"
               buttonColor={buttonColor}
               valorCredito={nullableNumber(form.watch('valor_credito'))}
               validadeCredito={form.watch('validade_credito') || null}
               disabled={contentLocked}
               showTestButton={false}
             />
             {form.formState.errors.corpo_lembrete?.message && <p className="rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-xs leading-5 text-[#a64220]" data-testid="error-reminder-content">{form.formState.errors.corpo_lembrete.message}</p>}
           </div>
         )}
       </section>
       {contentLocked && <p className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] px-4 py-3 text-xs leading-5 text-[#6d7180]" role="status" data-testid="campaign-content-locked">O corpo, assunto, remetente e links ficam bloqueados enquanto a campanha está agendada, enviando, pausada ou cancelada.</p>}
      {form.formState.errors.corpo?.message && <p className="rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-xs leading-5 text-[#a64220]" data-testid="error-email-content">{form.formState.errors.corpo.message}</p>}
      {isUploadPending && <p className="flex items-center gap-2 rounded-xl border border-[#d4e5df] bg-[#f1f7f5] px-4 py-3 text-xs text-[#247b79]" role="status" data-testid="status-image-upload-blocking"><LoaderCircle size={14} className="animate-spin" /> Aguarde o upload das imagens terminar para salvar a campanha.</p>}
      </div>

       <section id="campaign-operation-block" className="panel scroll-mt-6 p-5 sm:p-7">
         <div className="mb-6"><p className="section-kicker">06 · Operação</p><h2 className="mt-2 text-lg font-extrabold tracking-[-.04em] text-[#263044]">Quando e em que estado ela está?</h2></div>
          <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
            <Field label="Status"><div className="field-control flex items-center bg-[#f3eee7] font-bold text-[#565c6a]" data-testid="select-campaign-status">{statusLabels[campaign?.status ?? CampaignStatus.rascunho]}</div></Field>
            <div className="min-w-0">
              <Field label="Agendamento">
                <div className="min-w-0 space-y-2">
                  <input
                    {...form.register('agendada_para')}
                    type="datetime-local"
                    className="field-control block w-full min-w-0"
                    data-testid="input-scheduled-at"
                  />
                  <p className="text-xs leading-5 text-[#6d7180]" data-testid="text-scheduled-at-long">
                    {scheduledAtLongLabel
                      ? <>Data e hora no horário local: <strong className="font-bold text-[#263044]">{scheduledAtLongLabel}</strong></>
                      : 'Escolha uma data e hora para ver a confirmação por extenso.'}
                  </p>
                  {onSchedule && campaign?.status === 'rascunho' && (
                    <div className="space-y-2 pt-1">
                      <button
                        type="button"
                        onClick={() => { void requestSchedule(); }}
                        disabled={schedulePending || isPending || isUploadPending}
                        className="action-button action-button-primary w-full min-w-0 justify-center whitespace-normal text-center"
                        data-testid="button-schedule-campaign"
                      >
                        <Clock3 size={14} className="shrink-0" />
                        {schedulePending
                          ? 'Agendando...'
                          : isPending
                            ? 'Salvando...'
                            : isDirty
                              ? 'Salvar e revisar agendamento'
                              : 'Revisar agendamento'}
                      </button>
                      <p className="text-[10px] leading-4 text-[#8d8780]">
                        Este botão salva alterações pendentes e abre uma revisão; o envio só será agendado depois da confirmação. Para apenas salvar, use “Salvar alterações” no fim da página.
                      </p>
                    </div>
                  )}
                </div>
              </Field>
            </div>
            <Field label="Horas até o lembrete"><input {...form.register('lembrete_horas')} disabled={contentLocked} type="number" min="24" max="168" className="field-control disabled:cursor-not-allowed disabled:bg-[#f3eee7]" data-testid="input-reminder-hours" /></Field>
             <Field label="Teto por hora" hint="Sugestão inicial para a rampa: 100."><input {...form.register('teto_hora')} inputMode="numeric" className="field-control" placeholder="Sem limite" data-testid="input-hour-cap" /></Field>
             <Field label="Teto por dia" hint="Sugestão inicial para a rampa: 1.000."><input {...form.register('teto_dia')} inputMode="numeric" className="field-control" placeholder="Sem limite" data-testid="input-day-cap" /></Field>
              <Field label="Início da janela (São Paulo)" hint="Padrão: 09:00. Este horário está incluído.">
                <input {...form.register('janela_envio_inicio')} type="time" step="60" required className="field-control" data-testid="input-send-window-start" />
              </Field>
              <Field label="Fim da janela (São Paulo)" hint="Padrão: 20:00. Este horário não está incluído.">
                <input {...form.register('janela_envio_fim')} type="time" step="60" required aria-invalid={Boolean(form.formState.errors.janela_envio_fim)} className="field-control" data-testid="input-send-window-end" />
                {form.formState.errors.janela_envio_fim?.message && <p className="mt-1.5 text-[11px] font-semibold leading-4 text-[#a64220]" role="alert">{form.formState.errors.janela_envio_fim.message}</p>}
              </Field>
        </div>
         <div className="mt-6 grid gap-3 border-t border-[#eee7dc] pt-5 sm:grid-cols-2">
           <label className="flex items-start gap-3 rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-3 text-xs text-[#565c6a]"><input {...form.register('incluir_desengajados')} type="checkbox" className="mt-0.5 accent-[#e96527]" data-testid="checkbox-include-disengaged" /><span><strong className="block text-[#263044]">Incluir desengajados</strong><span className="mt-1 block leading-5">Permite incluir contatos fora da janela usual de engajamento nesta campanha.</span></span></label>
           <div className="flex items-start gap-3 rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-3 text-xs text-[#565c6a]" data-testid="status-test-sent"><CheckCircle2 size={15} className={`mt-0.5 ${campaign?.teste_enviado ? 'text-[#417846]' : 'text-[#aaa3a1]'}`} /><span><strong className="block text-[#263044]">Teste de conteúdo</strong><span className="mt-1 block leading-5">{campaign?.teste_enviado_em ? `Teste enviado em ${new Date(campaign.teste_enviado_em).toLocaleDateString('pt-BR')} às ${new Date(campaign.teste_enviado_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : 'Nenhum teste enviado ainda.'}</span></span></div>
         </div>
         {includeDisengaged && (
           <div className="mt-4 flex items-start gap-2 rounded-xl border-2 border-[#e8c56f] bg-[#fff7dc] px-4 py-3 text-xs leading-5 text-[#74561c]" role="alert" data-testid="warning-include-disengaged">
             <CircleAlert size={15} className="mt-0.5 shrink-0 text-[#b47b1c]" />
             <span><strong>Operação sensível:</strong> os padrões globais indicam {defaultsQuery.data ? formatNumber(defaultsQuery.data.desengajados_total) : '…'} contatos desengajados. Confirme se essa inclusão é intencional antes de salvar e agendar.</span>
           </div>
         )}
         {(campaign?.status === 'enviando' || campaign?.status === 'pausada') && (
           <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[#eee7dc] pt-5" data-testid="campaign-live-controls">
             <div><p className="text-xs font-extrabold text-[#263044]">Controles do envio</p><p className="mt-1 text-[11px] text-[#777984]">{campaign.status === 'enviando' ? 'Pause o disparo se precisar interromper a operação.' : 'Retome o disparo quando estiver pronto para continuar.'}</p></div>
             {campaign.status === 'enviando' && onPause && <button type="button" onClick={onPause} disabled={transitionPending} className="action-button action-button-secondary" data-testid="button-pause-campaign">{transitionPending ? <LoaderCircle size={15} className="animate-spin" /> : <Pause size={15} />} Pausar envio</button>}
             {campaign.status === 'pausada' && onResume && <button type="button" onClick={onResume} disabled={transitionPending} className="action-button action-button-primary" data-testid="button-resume-campaign">{transitionPending ? <LoaderCircle size={15} className="animate-spin" /> : <Play size={15} />} Retomar envio</button>}
           </div>
         )}
          {resumeConfirmationPanel}
          {campaign && ['agendada', 'enviando', 'pausada'].includes(campaign.status) && onCancel && (
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[#eee7dc] pt-5" data-testid="campaign-cancel-control">
               <div><p className="text-xs font-extrabold text-[#263044]">Cancelar campanha</p><p className="mt-1 text-[11px] text-[#777984]">Sem envios, volta para rascunho. Com algum envio, fica terminal; um lote ativo pode concluir.</p></div>
              <button type="button" onClick={onCancel} disabled={cancelPending} className="action-button action-button-secondary !text-[#a64220]" data-testid="button-cancel-campaign">
                {cancelPending ? <LoaderCircle size={15} className="animate-spin" /> : <X size={15} />} Cancelar envio
              </button>
            </div>
          )}
          {campaign?.status === 'cancelada' && onCancel && (
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[#eee7dc] pt-5" data-testid="campaign-cancelled-state">
              <div className="min-w-0">
                <p className="text-xs font-extrabold text-[#263044]">Campanha cancelada</p>
                <p className="mt-1 text-[11px] leading-5 text-[#777984]">
                  {campaignHasSentMessages === true
                    ? 'Já houve envio. Esta campanha é terminal; um lote ativo pode concluir. Crie outra campanha para um novo envio.'
                    : recipientsLoading
                      ? 'Verificando se algum e-mail foi enviado.'
                      : campaignHasSentMessages == null
                        ? 'Aguardando a atualização das métricas para confirmar se houve envio.'
                      : 'Campanhas canceladas antigas sem envios podem ser reabertas como rascunho.'}
                </p>
              </div>
              {campaignHasSentMessages === false && !recipientsLoading && (
                <button type="button" onClick={onCancel} disabled={cancelPending} className="action-button action-button-secondary" data-testid="button-reopen-cancelled-campaign">
                  {cancelPending ? <LoaderCircle size={15} className="animate-spin" /> : <RotateCcw size={15} />} Reabrir como rascunho
                </button>
              )}
            </div>
          )}
         {sendQuotaPanel}
         {campaign?.status === 'pausada' && (
           <div className="mt-5 rounded-xl border border-[#efc9ba] bg-[#fff3ee] px-4 py-3 text-xs leading-5 text-[#8e3a20]" data-testid="status-campaign-pause-reason">
             <strong className="block">{campaign.pausada_em ? `Pausada em ${formatDate(campaign.pausada_em)}` : 'Campanha pausada'}</strong>
             <span>{campaign.pausa_motivo || 'Motivo da pausa não informado.'}</span>
             {(campaign.pausa_taxa_bounce != null || campaign.pausa_taxa_reclamacao != null) && (
               <span className="mt-1 block text-[#a65d46]">
                 {campaign.pausa_taxa_bounce != null && `Bounce: ${formatPercentage(campaign.pausa_taxa_bounce * 100)}`}
                 {campaign.pausa_taxa_bounce != null && campaign.pausa_taxa_reclamacao != null && ' · '}
                 {campaign.pausa_taxa_reclamacao != null && `Reclamações: ${formatPercentage(campaign.pausa_taxa_reclamacao * 100)}`}
               </span>
             )}
           </div>
         )}
         {operationError && <div className="mt-5 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-sm leading-5 text-[#a64220]" role="alert" data-testid="status-campaign-operation-error"><div className="flex items-start gap-3"><CircleAlert size={17} className="mt-0.5 shrink-0" /><span>{operationError}</span></div></div>}
         {operationSuccess && <div className="mt-5 rounded-xl border border-[#b9d9bc] bg-[#eef7ee] px-4 py-3 text-sm leading-5 text-[#3f7b46]" role="status" data-testid="status-campaign-operation-success"><div className="flex items-start gap-3"><CheckCircle2 size={17} className="mt-0.5 shrink-0" /><span>{operationSuccess}</span></div></div>}
         {unsavedNavigationConfirmation}
         {scheduleConfirmationPanel}
      </section>

       {error && <div className="rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-sm leading-5 text-[#a64220]" data-testid="status-save-error"><div className="flex items-start gap-3"><CircleAlert size={17} className="mt-0.5 shrink-0" /><span>{getErrorMessage(error, 'Não foi possível salvar a campanha.')}</span></div></div>}
         <div>
           {campaign && <p className="mb-2 text-right text-[11px] leading-5 text-[#8d8780]">“Salvar alterações” apenas grava as mudanças da campanha; não inicia nem confirma o agendamento.</p>}
           <div className="flex flex-col-reverse justify-end gap-3 sm:flex-row"><Link href={campaign ? `/campaigns/${campaign.id}` : '/'} className="action-button action-button-secondary" data-testid="link-cancel-campaign">{draftId && !campaign ? 'Voltar à lista' : 'Cancelar'}</Link><button type="submit" disabled={isPending || isUploadPending} className={`action-button action-button-primary ${isDirty ? 'ring-2 ring-[#d35f2a] ring-offset-2' : ''}`} data-testid="button-save-campaign">{isPending ? <><LoaderCircle size={16} className="animate-spin" /> Salvando...</> : isUploadPending ? <><LoaderCircle size={16} className="animate-spin" /> Aguardando upload...</> : <><Save size={16} /> {saveLabel}</>}</button></div>
         </div>
    </form>
  );
}

function ImportSummary({
  summary,
  isPreview = false,
  campaignId,
}: {
  summary: ImportValidationSummary;
  isPreview?: boolean;
  campaignId: string;
}) {
  const maxRecency = Math.max(...(summary.recencia?.map((item) => item.quantidade) ?? [1]), 1);
  const hasDeliverySnapshot =
    typeof summary.total_na_lista === 'number' &&
    typeof summary.suprimidos_no_envio === 'number' &&
    typeof summary.receberao_de_fato === 'number';
  const issueRows = [
    ['E-mails inválidos', summary.emails_invalidos],
    ['Datas inválidas', summary.datas_invalidas],
    ['Datas ausentes', summary.datas_ausentes],
    ['Nomes ausentes', summary.nomes_ausentes],
    ['Telefones inválidos', summary.telefones_invalidos],
    ['Duplicados no arquivo', summary.duplicados_no_arquivo],
    ['Duplicados por e-mail', summary.duplicados_email],
    ['Duplicados por telefone', summary.duplicados_telefone],
    ['Suprimidos na validação', summary.suprimidos],
  ];
  return (
    <div className="mt-6 border-t border-[#eee7dc] pt-6" data-testid="import-validation-summary">
       <div className="mb-5 flex flex-col justify-between gap-2 sm:flex-row sm:items-end"><div><p className="section-kicker">{isPreview ? 'Prévia da validação' : 'Resultado da importação'}</p><h3 className="mt-2 text-xl font-extrabold tracking-[-.05em] text-[#263044]">{isPreview ? 'Confira os dados antes de confirmar.' : 'Resumo da importação concluída.'}</h3></div><span className="font-mono text-[9px] text-[#989498]" data-testid="text-import-storage-path">{summary.storage_path}</span></div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-9">
        <div className="metric-tile"><strong>{formatNumber(summary.total_linhas)}</strong><span>Linhas lidas</span></div>
         <div className="metric-tile border-[#cfe4c7] bg-[#f2f8ee]"><strong className="text-[#417846]">{formatNumber(summary.linhas_importadas)}</strong><span>{isPreview ? 'Importáveis' : 'Importadas'}</span></div>
         <div className="metric-tile border-[#efc9ba] bg-[#fff3ee]"><strong className="text-[#a64220]">{formatNumber(summary.linhas_descartadas)}</strong><span>Descartadas</span></div>
        <div className="metric-tile border-[#efc9ba] bg-[#fff3ee]"><strong className="text-[#a64220]">{formatNumber(summary.invalidos)}</strong><span>Inválidos</span></div>
          <div className="metric-tile border-[#cfe4c7] bg-[#f2f8ee]"><strong className="text-[#417846]">{formatNumber(summary.novos)}</strong><span>{isPreview ? 'Novos previstos' : 'Salvos'}</span></div>
          <div className="metric-tile"><strong>{formatNumber(summary.atualizados)}</strong><span>{isPreview ? 'Atualizações previstas' : 'Atualizados'}</span></div>
         <div className="metric-tile border-[#f1dfb8] bg-[#fff9e9]"><strong className="text-[#9b6b17]">{formatNumber(summary.duplicados_no_arquivo)}</strong><span>Duplicados</span></div>
          <div className="metric-tile"><strong>{formatNumber(summary.colunas_ignoradas)}</strong><span>Colunas ignoradas</span></div>
         <div className="metric-tile"><strong>{formatNumber(summary.suprimidos)}</strong><span>Suprimidos na validação</span></div>
      </div>
        {!isPreview && (hasDeliverySnapshot ? (
         <div className="mt-6 rounded-xl border border-[#d9e3e0] bg-[#f1f7f5] p-4" data-testid="import-current-delivery-summary">
           <div className="flex items-center justify-between gap-3"><h4 className="text-sm font-extrabold text-[#263044]">Situação da lista ao concluir</h4><ShieldCheck size={15} className="text-[#247b79]" /></div>
           <p className="mt-1 text-xs leading-5 text-[#6d7180]">Números calculados cruzando a lista com as regras de envio no momento em que a importação foi concluída.</p>
           <div className="mt-4 grid gap-3 sm:grid-cols-3">
             <div className="rounded-xl border border-[#d9e3e0] bg-white/70 p-3"><strong className="block text-xl font-extrabold tabular-nums text-[#263044]">{formatNumber(summary.total_na_lista)}</strong><span className="text-[11px] font-bold text-[#6d7180]">Total na lista</span></div>
             <div className="rounded-xl border border-[#efc9ba] bg-[#fff3ee] p-3"><strong className="block text-xl font-extrabold tabular-nums text-[#a64220]">{formatNumber(summary.suprimidos_no_envio)}</strong><span className="text-[11px] font-bold text-[#6d7180]">Serão suprimidos no envio</span></div>
             <div className="rounded-xl border border-[#cfe4c7] bg-[#f2f8ee] p-3"><strong className="block text-xl font-extrabold tabular-nums text-[#417846]">{formatNumber(summary.receberao_de_fato)}</strong><span className="text-[11px] font-bold text-[#6d7180]">Receberão de fato</span></div>
           </div>
         </div>
       ) : (
         <div className="mt-6 rounded-xl border border-[#f1dfb8] bg-[#fff9e9] p-4 text-xs leading-5 text-[#74561c]" role="status" data-testid="import-current-delivery-summary-unavailable">
           A importação foi concluída e os resultados estão salvos, mas não foi possível calcular a situação de entrega desta lista agora.
         </div>
        ))}
       <div className="mt-6 rounded-xl border border-[#e5ddd0] bg-[#fffdf9] p-4" data-testid="import-data-examples">
         <div className="flex items-center justify-between gap-3">
           <h4 className="text-sm font-extrabold text-[#263044]">Exemplos para revisão</h4>
           <span className="font-mono text-[9px] uppercase tracking-[.1em] text-[#989498]">até 3 por tipo</span>
         </div>
         <div className="mt-4 grid gap-4 lg:grid-cols-3">
           {[
             {
               title: 'E-mails inválidos',
               samples: summary.amostras_emails_invalidos ?? [],
             },
             {
               title: `Datas inválidas · ${summary.data_referencia_rotulo || 'referência'}`,
               samples: summary.amostras_datas_invalidas ?? [],
             },
             {
               title: `Datas ausentes · ${summary.data_referencia_rotulo || 'referência'}`,
               samples: summary.amostras_datas_ausentes ?? [],
             },
           ].map((group) => (
             <section key={group.title} className="min-w-0 rounded-lg border border-[#eee7dc] bg-[#f8f3ec] p-3">
               <h5 className="text-xs font-extrabold text-[#42495b]">{group.title}</h5>
               {group.samples.length === 0 ? (
                 <p className="mt-2 text-[11px] text-[#7d7e87]">Nenhum exemplo.</p>
               ) : (
                 <ul className="mt-2 space-y-2">
                   {group.samples.map((item, index) => (
                     <li key={`${item.linha}-${index}`} className="break-words text-[11px] leading-5 text-[#626876]" data-testid={`import-example-${group.title}-${index}`}>
                       <span className="font-mono font-bold text-[#a64220]">Linha {item.linha}:</span>{" "}
                       <span>{item.valor || '(vazio)'}</span>
                       {item.email && <span className="block text-[#747783]">E-mail associado: {item.email}</span>}
                     </li>
                   ))}
                 </ul>
               )}
             </section>
           ))}
         </div>
       </div>
       <ImportDataQualityNotices summary={summary} campaignId={campaignId} isPreview={isPreview} />
      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_1.2fr]">
        <div className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-4">
          <div className="flex items-center justify-between"><h4 className="text-sm font-extrabold text-[#263044]">Pontos de atenção</h4><CircleAlert size={15} className="text-[#d35f2a]" /></div>
          <div className="mt-4 space-y-3">{issueRows.map(([label, value]) => <div key={label as string} className="flex items-center justify-between gap-3 text-xs"><span className="text-[#6d7180]">{label}</span><span className={`font-mono font-medium ${Number(value) > 0 ? 'text-[#a64220]' : 'text-[#8a8790]'}`}>{formatNumber(Number(value))}</span></div>)}</div>
        </div>
        <div className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-4">
           <div className="flex items-center justify-between gap-3"><h4 className="text-sm font-extrabold text-[#263044]">Recência: {summary.data_referencia_rotulo || 'data de referência'}</h4><Clock3 size={15} className="shrink-0 text-[#247b79]" /></div>
          <div className="mt-5 space-y-4">{(summary.recencia ?? []).length === 0 ? <p className="text-xs text-[#7d7e87]">A API não retornou distribuição de recência.</p> : summary.recencia.map((bucket) => <div key={bucket.faixa}><div className="mb-1.5 flex justify-between gap-3 font-mono text-[9px] uppercase tracking-[.08em] text-[#7d7e87]"><span>{bucket.faixa}</span><span>{formatNumber(bucket.quantidade)}</span></div><div className="h-2 overflow-hidden rounded-full bg-[#e6ded3]"><div className="h-full rounded-full bg-[#247b79] transition-[width] duration-500" style={{ width: `${Math.max(4, (bucket.quantidade / maxRecency) * 100)}%` }} /></div></div>)}</div>
        </div>
      </div>
      <div className="mt-6 rounded-xl border border-[#e5ddd0] bg-[#fffdf9] p-4">
        <div className="flex items-center justify-between"><h4 className="text-sm font-extrabold text-[#263044]">Amostras de erros</h4><span className="font-mono text-[9px] uppercase tracking-[.1em] text-[#989498]">{summary.amostras_erros?.length ?? 0} mostradas</span></div>
        {(summary.amostras_erros ?? []).length === 0 ? <p className="mt-4 flex items-center gap-2 text-xs text-[#417846]"><CheckCircle2 size={15} /> Nenhuma amostra de erro retornada.</p> : <div className="mt-4 overflow-hidden rounded-lg border border-[#eee7dc]"><div className="grid grid-cols-[75px_1fr] bg-[#f7f2eb] px-3 py-2 font-mono text-[9px] uppercase tracking-[.1em] text-[#8b8d96]"><span>Linha</span><span>Motivo</span></div>{summary.amostras_erros.map((item, index) => <div key={`${item.linha}-${index}`} className="grid grid-cols-[75px_1fr] border-t border-[#eee7dc] px-3 py-2.5 text-xs text-[#626876]"><span className="font-mono text-[#a64220]">{item.linha}</span><span className="break-all">{item.motivo}</span></div>)}</div>}
      </div>
    </div>
  );
}

export function ImportPanel({ campaignId }: { campaignId: string }) {
  const queryClient = useQueryClient();
  const requestUpload = useRequestCampaignImportUploadUrl();
  const validateImport = useValidateCampaignImport();
  const lookupImportMapping = useLookupCampaignImportMapping();
  const confirmImportMutation = useConfirmCampaignImport();
  const cancelImportMutation = useCancelCampaignImport();
  const recipientSummaryQuery = useGetCampaignRecipientSummary(campaignId, {
    query: {
      enabled: Boolean(campaignId),
      queryKey: getGetCampaignRecipientSummaryQueryKey(campaignId),
    },
  });
  const existingReferenceDateType =
    recipientSummaryQuery.data?.data_referencia_tipo ?? null;
  const existingReferenceDateLabel = existingReferenceDateType
    ? recipientSummaryQuery.data?.data_referencia_rotulo ?? null
    : null;
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [deduplicatePhone, setDeduplicatePhone] = useState(false);
  const [summary, setSummary] = useState<ImportValidationSummary | null>(null);
  const [importJobId, setImportJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'requesting' | 'uploading' | 'processing' | 'awaiting-confirmation'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [headerInspection, setHeaderInspection] = useState<Awaited<ReturnType<typeof inspectCampaignCsvHeader>> | null>(null);
  const [headerInspectionError, setHeaderInspectionError] = useState<string | null>(null);
  const [headerInspecting, setHeaderInspecting] = useState(false);
  const [columnMapping, setColumnMapping] = useState<CampaignCsvImportTarget[]>([]);
  const [referenceDateType, setReferenceDateType] = useState<'' | ReferenceDateMeaning>('');
  const [referenceDateLabel, setReferenceDateLabel] = useState('');
  const [awaitingDateConfirmation, setAwaitingDateConfirmation] = useState(false);
  const [mappingLookupLoading, setMappingLookupLoading] = useState(false);
  const [mappingLookupError, setMappingLookupError] = useState<string | null>(null);
  const [cancelStatus, setCancelStatus] = useState<string | null>(null);
  const headerInspectionRequest = useRef(0);
  const mappingManuallyEditedFor = useRef<number | null>(null);
  const importJobQuery = useGetCampaignImport(campaignId, importJobId ?? '', {
    query: {
      enabled: Boolean(importJobId),
      queryKey: getGetCampaignImportQueryKey(campaignId, importJobId ?? ''),
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        if (
          status === 'concluida' ||
          status === 'erro' ||
          status === 'aguardando_confirmacao' ||
          status === 'cancelada'
        ) return false;
        return query.state.error ? 3000 : 1000;
      },
    },
  });

  useEffect(() => {
    setReferenceDateType(existingReferenceDateType ?? '');
    setReferenceDateLabel(
      existingReferenceDateType === 'outro'
        ? existingReferenceDateLabel ?? ''
        : '',
    );
  }, [campaignId, existingReferenceDateLabel, existingReferenceDateType]);

  useEffect(() => {
    const job = importJobQuery.data;
    if (!job) return;
    if (job.status === 'aguardando_confirmacao') {
      setSummary(job.resultado);
      setError(null);
      setAwaitingDateConfirmation(true);
      setPhase('awaiting-confirmation');
      return;
    }
    if (job.status === 'concluida') {
      setSummary(job.resultado);
      setError(null);
      setAwaitingDateConfirmation(false);
      setImportJobId(null);
      setPhase('idle');
      queryClient.invalidateQueries({ queryKey: getGetCampaignRecipientSummaryQueryKey(campaignId) });
      queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
      return;
    }
    if (job.status === 'erro') {
      setError(job.erro ?? 'Não foi possível validar o arquivo.');
      setAwaitingDateConfirmation(false);
      setImportJobId(null);
      setPhase('idle');
      return;
    }
    if (job.status === 'cancelada') {
      setAwaitingDateConfirmation(false);
      setImportJobId(null);
      setPhase('idle');
    }
  }, [campaignId, importJobQuery.data, queryClient]);

  useEffect(() => {
    if (!importJobQuery.isError || !importJobId) return;
    setError(getErrorMessage(importJobQuery.error, 'Não foi possível consultar o progresso da validação.'));
  }, [importJobQuery.error, importJobQuery.isError, importJobId]);

  const chooseFile = (nextFile?: File) => {
    if (!nextFile) return;
    const requestId = ++headerInspectionRequest.current;
    if (!nextFile.name.toLowerCase().endsWith('.csv') && nextFile.type !== 'text/csv') {
      setError('Escolha um arquivo CSV para continuar.');
      setFile(null);
      setSummary(null);
      setImportJobId(null);
      setHeaderInspection(null);
      setHeaderInspectionError(null);
      setHeaderInspecting(false);
       setColumnMapping([]);
       setMappingLookupError(null);
       setMappingLookupLoading(false);
       setAwaitingDateConfirmation(false);
       setReferenceDateType(existingReferenceDateType ?? '');
       setReferenceDateLabel('');
      setImportConfirmed(false);
       setCancelStatus(null);
      if (inputRef.current) inputRef.current.value = '';
      return;
    }
    setError(null);
    setSummary(null);
    setImportJobId(null);
    setImportConfirmed(false);
    setAwaitingDateConfirmation(false);
    setCancelStatus(null);
    setHeaderInspection(null);
    setHeaderInspectionError(null);
    setColumnMapping([]);
    setMappingLookupError(null);
    setMappingLookupLoading(false);
    mappingManuallyEditedFor.current = null;
    setReferenceDateType(existingReferenceDateType ?? '');
    setReferenceDateLabel(
      existingReferenceDateType === 'outro'
        ? existingReferenceDateLabel ?? ''
        : '',
    );
    setHeaderInspecting(true);
    setFile(nextFile);
    void inspectCampaignCsvHeader(nextFile)
      .then((inspection) => {
        if (requestId === headerInspectionRequest.current) {
          setHeaderInspection(inspection);
          const suggestedMapping = suggestCampaignCsvMapping(inspection.columns);
          setColumnMapping(suggestedMapping);
          if (inspection.columns.length === 0) return;
          setMappingLookupLoading(true);
          void lookupImportMapping
            .mutateAsync({
              campaignId,
              data: { cabecalhos: inspection.columns },
            })
            .then((savedMapping) => {
              if (
                requestId !== headerInspectionRequest.current ||
                mappingManuallyEditedFor.current === requestId
              ) return;
              const stored = savedMapping.mapeamento;
              const uniqueTargets =
                stored !== null &&
                new Set(stored.filter((target) => target !== 'ignore')).size ===
                  stored.filter((target) => target !== 'ignore').length;
              if (stored && stored.length === inspection.columns.length && uniqueTargets) {
                setColumnMapping(stored as CampaignCsvImportTarget[]);
              } else if (stored) {
                setMappingLookupError(
                  'O mapeamento salvo não corresponde a este arquivo; revise as sugestões.',
                );
              }
            })
            .catch(() => {
              if (requestId === headerInspectionRequest.current) {
                setMappingLookupError(
                  'Não foi possível carregar o mapeamento salvo. Revise as sugestões antes de importar.',
                );
              }
            })
            .finally(() => {
              if (requestId === headerInspectionRequest.current) {
                setMappingLookupLoading(false);
              }
            });
        }
      })
      .catch((inspectionError: unknown) => {
        if (requestId === headerInspectionRequest.current) {
          setHeaderInspectionError(
            inspectionError instanceof Error
              ? inspectionError.message
              : 'Não foi possível ler o cabeçalho do CSV.',
          );
        }
      })
      .finally(() => {
        if (requestId === headerInspectionRequest.current) {
          setHeaderInspecting(false);
        }
      });
  };
  const clearSelectedFile = () => {
    headerInspectionRequest.current += 1;
    setFile(null);
    setHeaderInspection(null);
    setHeaderInspectionError(null);
    setHeaderInspecting(false);
    setColumnMapping([]);
    setMappingLookupError(null);
    setMappingLookupLoading(false);
    setAwaitingDateConfirmation(false);
    setReferenceDateType(existingReferenceDateType ?? '');
    setReferenceDateLabel(
      existingReferenceDateType === 'outro'
        ? existingReferenceDateLabel ?? ''
        : '',
    );
    setImportConfirmed(false);
    setCancelStatus(null);
    setSummary(null);
    setError(null);
    if (inputRef.current) inputRef.current.value = '';
  };
  const onDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragging(false);
    chooseFile(event.dataTransfer.files?.[0]);
  };
  const validate = async () => {
    if (!file) {
      setError('Selecione um CSV antes de validar.');
      return;
    }
    if (headerInspecting) {
      setError('Aguarde a leitura do cabeçalho do CSV antes de continuar.');
      return;
    }
    if (headerInspectionError || !headerInspection) {
      setError(headerInspectionError ?? 'Não foi possível confirmar o cabeçalho do CSV.');
      return;
    }
    if (columnMapping.length !== headerInspection.columns.length) {
      setError('Confira o mapeamento de todas as colunas antes de continuar.');
      return;
    }
    if (!columnMapping.includes('email')) {
      setError('Associe uma coluna ao campo de e-mail. Esse é o único campo obrigatório.');
      return;
    }
    const hasReferenceDate = columnMapping.includes('reference_date');
    if (hasReferenceDate && !referenceDateType) {
      setError('Escolha o significado da data de referência.');
      return;
    }
    if (hasReferenceDate && referenceDateType === 'outro' && !referenceDateLabel.trim()) {
      setError('Informe o nome do significado da data de referência.');
      return;
    }
    if (recipientSummaryQuery.isLoading || recipientSummaryQuery.isError) {
      setError('Aguarde a consulta da lista de destinatários terminar antes de validar.');
      return;
    }
    const existingRecipients =
      recipientSummaryQuery.data?.total_na_lista ??
      recipientSummaryQuery.data?.total ??
      0;
    if (existingRecipients > 0 && !importConfirmed) {
      setError('Confirme que a nova base deve ser somada aos destinatários atuais.');
      return;
    }
    setError(null);
    let transferStage: 'upload-url' | 'storage-put' | 'import-validation' = 'upload-url';
    try {
      setPhase('requesting');
      const upload = await requestUpload.mutateAsync({ campaignId, data: { nome_arquivo: file.name, tamanho: file.size } });
      setPhase('uploading');
      transferStage = 'storage-put';
      const uploadBody = new FormData();
      uploadBody.append('cacheControl', '3600');
      uploadBody.append('', file);
      const response = await fetch(upload.signed_url, { method: 'PUT', body: uploadBody });
      if (!response.ok) {
        const responseText = await response.text().catch(() => '');
        console.error('Campaign CSV storage upload failed', {
          stage: transferStage,
          campaignId,
          fileName: file.name,
          fileSize: file.size,
          status: response.status,
          statusText: response.statusText,
          responseText,
        });
        throw Object.assign(new Error('O Storage recusou o envio do CSV.'), {
          status: response.status,
          statusText: response.statusText,
          responseText,
        });
      }
       setPhase('processing');
       transferStage = 'import-validation';
        const job = await validateImport.mutateAsync({
          campaignId,
          data: {
            storage_path: upload.path,
            deduplicar_por_telefone: deduplicatePhone,
            cabecalhos: headerInspection.columns,
            mapeamento: columnMapping as ImportColumnTarget[],
            data_referencia_tipo: hasReferenceDate
              ? referenceDateType || null
              : null,
            data_referencia_rotulo:
              hasReferenceDate && referenceDateType === 'outro'
                ? referenceDateLabel.trim() || null
                : null,
          },
        });
       setImportJobId(job.id);
       queryClient.invalidateQueries({ queryKey: getGetCampaignAuditQueryKey(campaignId) });
    } catch (uploadError) {
      setPhase('idle');
      console.error('Campaign CSV operation failed', {
        stage: transferStage,
        campaignId,
        fileName: file.name,
        fileSize: file.size,
        name: uploadError instanceof Error ? uploadError.name : typeof uploadError,
        message: uploadError instanceof Error ? uploadError.message : String(uploadError),
        status: uploadError && typeof uploadError === 'object' && 'status' in uploadError
          ? (uploadError as { status?: unknown }).status
          : undefined,
      });
      const nextStep = transferStage === 'storage-put'
        ? 'O CSV não foi enviado. Verifique a conexão e tente novamente; se persistir, encaminhe os detalhes técnicos ao suporte.'
        : 'Tente novamente. Se persistir, encaminhe os detalhes técnicos ao suporte.';
      setError(getDetailedFailureMessage(
        uploadError,
        'Não foi possível concluir a validação do CSV.',
        nextStep,
      ));
    }
  };
  const updateColumnMapping = (
    index: number,
    target: CampaignCsvImportTarget,
  ) => {
    mappingManuallyEditedFor.current = headerInspectionRequest.current;
    setColumnMapping((current) => {
      const next = [...current];
      if (target !== 'ignore') {
        next.forEach((assignedTarget, candidateIndex) => {
          if (candidateIndex !== index && assignedTarget === target) {
            next[candidateIndex] = 'ignore';
          }
        });
      }
      next[index] = target;
      return next;
    });
  };
  const confirmInvalidDateImport = async () => {
    if (!importJobId) return;
    setError(null);
    try {
      const confirmedJob = await confirmImportMutation.mutateAsync({
        campaignId,
        importId: importJobId,
        data: { continuar_com_datas_invalidas: true },
      });
      queryClient.setQueryData(
        getGetCampaignImportQueryKey(campaignId, importJobId),
        confirmedJob,
      );
      setSummary(null);
      setAwaitingDateConfirmation(false);
      setPhase('processing');
      queryClient.invalidateQueries({
        queryKey: getGetCampaignAuditQueryKey(campaignId),
      });
    } catch (confirmationError) {
      setError(
        getErrorMessage(
          confirmationError,
          'Não foi possível confirmar a importação com datas inválidas.',
        ),
      );
    }
  };
  const cancelInvalidDateImport = async () => {
    if (!importJobId) return;
    setError(null);
    try {
      const cancelledJob = await cancelImportMutation.mutateAsync({
        campaignId,
        importId: importJobId,
      });
      queryClient.setQueryData(
        getGetCampaignImportQueryKey(campaignId, importJobId),
        cancelledJob,
      );
      setImportJobId(null);
      setSummary(null);
      setAwaitingDateConfirmation(false);
      setPhase('idle');
      setCancelStatus(
        'Importação cancelada antes de salvar destinatários. Nenhuma linha foi importada.',
      );
    } catch (cancellationError) {
      setError(
        getErrorMessage(
          cancellationError,
          'Não foi possível cancelar a importação em análise.',
        ),
      );
    }
  };
  const isBusy = phase !== 'idle';
  const existingRecipients =
    recipientSummaryQuery.data?.total_na_lista ??
    recipientSummaryQuery.data?.total ??
    0;
  const job = importJobQuery.data;
  const progress = job?.total_linhas
    ? Math.min(100, Math.round((job.linhas_processadas / job.total_linhas) * 100))
    : null;
  const phaseLabel = phase === 'requesting'
    ? 'Preparando upload...'
    : phase === 'uploading'
      ? 'Enviando arquivo...'
      : phase === 'processing'
        ? 'Processando destinatários...'
        : phase === 'awaiting-confirmation'
          ? 'Aguardando decisão...'
          : 'Validar CSV';

  return (
    <section className="panel p-5 sm:p-7" data-testid="panel-import">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div><p className="section-kicker">Importação de destinatários</p><h2 className="mt-2 text-xl font-extrabold tracking-[-.05em] text-[#263044]">Traga a base. Nós mostramos o risco.</h2><p className="mt-2 max-w-2xl text-sm leading-6 text-[#747783]">O arquivo é enviado diretamente para o armazenamento assinado e só depois validado. Nada é enviado a clientes nesta fase.</p></div>
        <div className="flex shrink-0 items-center gap-2 rounded-full border border-[#cfe4c7] bg-[#f2f8ee] px-3 py-2 font-mono text-[9px] uppercase tracking-[.12em] text-[#417846]"><ShieldCheck size={13} /> Sem envio</div>
      </div>
      <div className={`drop-zone mt-6 p-6 text-center ${dragging ? 'is-dragging' : ''}`} data-testid="dropzone-import">
        <label htmlFor="campaign-csv" onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop} className="block cursor-pointer">
          <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[#d7ef56] text-[#263044] shadow-[4px_4px_0_#e96527]"><UploadCloud size={25} /></span>
          <span className="mt-5 block text-sm font-extrabold text-[#263044]">{file ? file.name : 'Solte o CSV aqui ou escolha um arquivo'}</span>
          <span className="mt-2 block text-xs text-[#7d7e87]">{file ? `${(file.size / 1024).toFixed(1)} KB · ${headerInspecting ? 'lendo cabeçalho...' : headerInspection ? `separador: ${headerInspection.separatorLabel}` : 'pronto para validação'}` : 'Somente .csv · os bytes não passam pelo servidor da API'}</span>
          <input ref={inputRef} id="campaign-csv" type="file" accept=".csv,text/csv" className="sr-only" disabled={isBusy} onChange={(event) => chooseFile(event.target.files?.[0])} data-testid="input-import-csv" />
        </label>
      </div>
      {headerInspectionError && (
        <div className="mt-5 flex items-start gap-3 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-sm leading-5 text-[#a64220]" role="alert" data-testid="status-import-header-error">
          <CircleAlert size={17} className="mt-0.5 shrink-0" />
          <span>{headerInspectionError} Selecione outro CSV ou tente novamente.</span>
        </div>
      )}
      {file && headerInspection && (
        <CampaignCsvMappingPanel
          inspection={headerInspection}
          mapping={columnMapping}
          onMappingChange={updateColumnMapping}
          referenceDateType={referenceDateType}
          onReferenceDateTypeChange={setReferenceDateType}
          referenceDateLabel={referenceDateLabel}
          onReferenceDateLabelChange={setReferenceDateLabel}
          existingReferenceDateType={existingReferenceDateType}
          existingReferenceDateLabel={existingReferenceDateLabel}
          hasExistingRecipients={existingRecipients > 0}
          disabled={isBusy || headerInspecting}
        />
      )}
      {mappingLookupLoading && (
        <p className="mt-3 text-xs text-[#737783]" role="status" data-testid="status-mapping-lookup">
          Consultando o mapeamento salvo para estes cabeçalhos...
        </p>
      )}
      {mappingLookupError && (
        <div className="mt-3 rounded-lg border border-[#e8c56f] bg-[#fff7dc] px-3 py-2 text-xs text-[#74561c]" role="status" data-testid="status-mapping-lookup-error">
          {mappingLookupError} A importação continua disponível com o mapeamento atual.
        </div>
      )}
      {file && existingRecipients > 0 && (
        <div className="mt-5 flex flex-col gap-3 rounded-xl border-2 border-[#e8c56f] bg-[#fff7dc] px-4 py-4 text-sm leading-6 text-[#74561c] sm:flex-row sm:items-center sm:justify-between" role="alert" data-testid="status-existing-recipients-warning">
          <p><strong>Esta campanha já contém {formatNumber(existingRecipients)} destinatários. A importação vai somar a eles.</strong></p>
           <button type="button" onClick={() => setImportConfirmed(true)} disabled={importConfirmed || isBusy} className="action-button action-button-secondary shrink-0 !border-[#d6b95c] !bg-[#fffdf1] !text-[#74561c] disabled:opacity-60" data-testid="button-confirm-import-sum">{importConfirmed ? <><CheckCircle2 size={14} /> Soma confirmada</> : 'Continuar e somar'}</button>
        </div>
      )}
      {recipientSummaryQuery.isError && (
        <div className="mt-5 flex items-start justify-between gap-3 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-xs leading-5 text-[#a64220]" data-testid="status-recipient-count-import-error">
          <span>Não foi possível consultar os destinatários atuais. A validação fica bloqueada até essa contagem ser confirmada.</span>
          <button type="button" onClick={() => recipientSummaryQuery.refetch()} className="font-bold underline" data-testid="button-retry-recipient-count">Tentar novamente</button>
        </div>
      )}
      <div className="mt-5 flex flex-col justify-between gap-4 border-t border-[#eee7dc] pt-5 sm:flex-row sm:items-center">
        <label className="flex items-start gap-3 text-xs text-[#626876]"><input type="checkbox" checked={deduplicatePhone} onChange={(event) => setDeduplicatePhone(event.target.checked)} className="mt-0.5 accent-[#e96527]" data-testid="checkbox-deduplicate-phone" /><span><strong className="block text-[#263044]">Deduplicar por telefone</strong><span className="mt-1 block leading-5">Além do e-mail, considera o telefone na validação.</span></span></label>
           <button type="button" onClick={validate} disabled={!file || isBusy || headerInspecting || mappingLookupLoading || Boolean(headerInspectionError) || !headerInspection || !columnMapping.includes('email') || (columnMapping.includes('reference_date') && (!referenceDateType || (referenceDateType === 'outro' && !referenceDateLabel.trim()))) || recipientSummaryQuery.isLoading || recipientSummaryQuery.isError || (existingRecipients > 0 && !importConfirmed)} className="action-button action-button-primary" data-testid="button-validate-import">{isBusy ? <><LoaderCircle size={16} className="animate-spin" /> {phaseLabel}</> : <><FileCheck2 size={16} /> {phaseLabel}</>}</button>
      </div>
      {phase === 'processing' && job && <div className="mt-5 rounded-xl border border-[#d9e3e0] bg-[#f1f7f5] p-4" data-testid="import-progress">
        <div className="flex items-center justify-between gap-3 text-xs font-bold text-[#247b79]">
          <span>{job.status === 'pendente' ? 'Aguardando processamento...' : 'Validação em andamento...'}</span>
          <span>{progress == null ? `${formatNumber(job.linhas_processadas)} linhas processadas` : `${progress}%`}</span>
        </div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#dce9e5]">
          <div className="h-full rounded-full bg-[#247b79] transition-[width] duration-500" style={{ width: `${progress ?? 4}%` }} />
        </div>
        <p className="mt-2 text-[11px] text-[#6d7f7c]">{job.total_linhas == null ? 'Lendo o arquivo e contando linhas...' : `${formatNumber(job.linhas_processadas)} de ${formatNumber(job.total_linhas)} linhas`}</p>
      </div>}
      {awaitingDateConfirmation && summary && (
        <section className="mt-5 rounded-xl border-2 border-[#d85c25] bg-[#fff0e8] p-4 text-sm leading-6 text-[#8f351c]" role="alert" data-testid="panel-invalid-date-confirmation">
          <div className="flex items-start gap-3">
            <CircleAlert size={19} className="mt-1 shrink-0" />
            <div className="min-w-0 flex-1">
              <h3 className="font-extrabold">Há {formatNumber(summary.datas_invalidas)} data(s) não reconhecida(s)</h3>
              <p className="mt-1">
                Nenhum destinatário foi salvo. Se continuar, as datas inválidas ficarão vazias; e-mails válidos e os demais campos serão importados.
              </p>
              <ul className="mt-3 space-y-1 text-xs" data-testid="list-invalid-date-examples">
                {(summary.amostras_datas_invalidas ?? []).map((sample, index) => (
                  <li key={`${sample.linha}-${index}`} className="break-words">
                    <strong>Linha {sample.linha}:</strong> {sample.valor || '(vazio)'}
                    {sample.email && <span className="block">E-mail: {sample.email}</span>}
                  </li>
                ))}
              </ul>
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={confirmInvalidDateImport}
                  disabled={confirmImportMutation.isPending || cancelImportMutation.isPending}
                  className="action-button action-button-primary disabled:opacity-60"
                  data-testid="button-confirm-invalid-dates"
                >
                  {confirmImportMutation.isPending ? <><LoaderCircle size={15} className="animate-spin" /> Confirmando...</> : 'Importar mesmo assim'}
                </button>
                <button
                  type="button"
                  onClick={cancelInvalidDateImport}
                  disabled={confirmImportMutation.isPending || cancelImportMutation.isPending}
                  className="action-button action-button-secondary !border-[#d8c2b7] !bg-white !text-[#626876] disabled:opacity-60"
                  data-testid="button-cancel-invalid-dates"
                >
                  {cancelImportMutation.isPending ? <><LoaderCircle size={15} className="animate-spin" /> Cancelando...</> : 'Cancelar importação'}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
      {cancelStatus && <p className="mt-4 rounded-lg border border-[#cfe4c7] bg-[#f2f8ee] px-3 py-2 text-xs text-[#417846]" role="status" data-testid="status-import-cancelled">{cancelStatus}</p>}
      {error && <div className="mt-5 flex items-start gap-3 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-sm leading-5 text-[#a64220]" data-testid="status-import-error"><CircleAlert size={17} className="mt-0.5 shrink-0" /><span>{error}</span><button type="button" onClick={() => setError(null)} className="ml-auto rounded p-1" aria-label="Fechar erro de importação" data-testid="button-dismiss-import-error"><X size={14} /></button></div>}
      {summary && <ImportSummary summary={summary} campaignId={campaignId} isPreview={awaitingDateConfirmation} />}
    </section>
  );
}

export function RecipientSummaryPanel({
  summary,
  campaignStatus,
  loading,
  onClear,
  confirmClear,
  onCancelClear,
  canClear,
  clearPending,
  error,
  clearError,
}: {
  summary?: CampaignRecipientSummary;
  campaignStatus?: CampaignStatus;
  loading: boolean;
  onClear: () => void;
  confirmClear: boolean;
  onCancelClear: () => void;
  canClear: boolean;
  clearPending: boolean;
  error?: string | null;
  clearError?: string | null;
}) {
  const statusRows = [
    { key: 'pendente', label: 'Pendente', tone: 'text-[#9b6b17]', dot: 'bg-[#d5a42e]' },
    { key: 'enviado', label: 'Enviado', tone: 'text-[#247b79]', dot: 'bg-[#247b79]' },
    { key: 'entregue', label: 'Status atual: entregue', tone: 'text-[#417846]', dot: 'bg-[#63a76f]' },
    { key: 'bounce', label: 'Bounce', tone: 'text-[#a64220]', dot: 'bg-[#bd4f26]' },
    { key: 'bloqueado', label: 'Bloqueado', tone: 'text-[#8e3a20]', dot: 'bg-[#d35f2a]' },
    { key: 'suprimido', label: 'Suprimido (processado)', tone: 'text-[#6d7180]', dot: 'bg-[#8f9299]' },
    { key: 'erro', label: 'Erro', tone: 'text-[#a64220]', dot: 'bg-[#bd4f26]' },
  ] as const;
  const maxRecency = Math.max(...(summary?.recencia.map((item) => item.quantidade) ?? [1]), 1);
  const reputationMetrics = summary?.reputacao &&
    summary.metricas_email_calculado_em != null
    ? [
        {
          key: 'bounce',
          label: 'Bounce permanente',
          description: 'Endereços rejeitados permanentemente pelo provedor.',
          metric: summary.reputacao.bounce,
          denominator: summary.reputacao.total_enviado,
        },
        {
          key: 'reclamacao',
          label: 'Reclamação',
          description: 'Destinatários que marcaram a mensagem como spam.',
          metric: summary.reputacao.reclamacao,
          denominator: summary.reputacao.total_entregue,
        },
      ]
    : [];
  const emailMetrics = summary?.metricas_email &&
    summary.metricas_email_calculado_em != null
    ? [
        { key: 'enviados', label: 'Enviados', base: 'lista', metric: summary.metricas_email.enviados },
        { key: 'entregues', label: 'Entrega confirmada em algum momento', base: 'enviados', metric: summary.metricas_email.entregues },
        { key: 'aberturas', label: 'Aberturas únicas', base: 'entregues', metric: summary.metricas_email.aberturas },
        { key: 'cliques', label: 'Cliques únicos', base: 'entregues', metric: summary.metricas_email.cliques },
        { key: 'bounces', label: 'Bounces totais', base: 'enviados', metric: summary.metricas_email.bounces },
        { key: 'bounces_permanentes', label: 'Bounces permanentes', base: 'enviados', metric: summary.metricas_email.bounces_permanentes },
        { key: 'bounces_temporarios', label: 'Bounces temporários', base: 'enviados', metric: summary.metricas_email.bounces_temporarios },
        { key: 'bounces_indeterminados', label: 'Bounces não classificados', base: 'enviados', metric: summary.metricas_email.bounces_indeterminados },
        { key: 'reclamacoes', label: 'Reclamações', base: 'entregues', metric: summary.metricas_email.reclamacoes },
        { key: 'descadastros', label: 'Descadastros', base: 'entregues', metric: summary.metricas_email.descadastros },
      ]
    : [];

  return (
    <section className="panel relative z-0 p-5 shadow-[0_12px_34px_rgba(38,48,68,.08)] sm:p-7" data-testid="panel-recipient-summary">
      <div className="flex flex-col justify-between gap-4 border-b border-[#eee7dc] pb-5 sm:flex-row sm:items-start">
        <div>
          <p className="section-kicker">Gestão da base</p>
          <h2 className="mt-2 text-xl font-extrabold tracking-[-.05em] text-[#263044]">Destinatários desta campanha</h2>
          <p className="mt-1 text-xs text-[#7d7e87]">A contagem considera a lista principal, sem os destinatários de lembrete.</p>
        </div>
        <div className="flex flex-wrap items-stretch justify-end gap-2">
          <div className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] px-3 py-2.5 text-right">
            <span className="block font-mono text-[9px] uppercase tracking-[.1em] text-[#6d7180]">Total na lista</span>
            <strong className="mt-1 block text-2xl font-extrabold tabular-nums tracking-[-.06em] text-[#263044]" data-testid="text-recipient-list-total">{loading ? '…' : error ? '—' : formatNumber(summary?.total_na_lista)}</strong>
          </div>
          <div className="rounded-xl border border-[#efc9ba] bg-[#fff3ee] px-3 py-2.5 text-right">
            <span className="block font-mono text-[9px] uppercase tracking-[.1em] text-[#a64220]">Serão suprimidos no envio</span>
            <strong className="mt-1 block text-2xl font-extrabold tabular-nums tracking-[-.06em] text-[#a64220]" data-testid="text-recipient-suppressed">{loading ? '…' : error ? '—' : formatNumber(summary?.suprimidos_no_envio)}</strong>
          </div>
          <div className="rounded-xl border border-[#cfe4c7] bg-[#f2f8ee] px-3 py-2.5 text-right">
            <span className="block font-mono text-[9px] uppercase tracking-[.1em] text-[#417846]">Receberão de fato</span>
            <strong className="mt-1 block text-3xl font-extrabold tabular-nums tracking-[-.07em] text-[#247b79]" data-testid="text-recipient-total">{loading ? '…' : error ? '—' : formatNumber(summary?.receberao_de_fato)}</strong>
          </div>
          <button type="button" onClick={onClear} aria-describedby={confirmClear ? 'clear-recipients-confirmation' : undefined} disabled={clearPending || loading || !canClear || !summary?.total_na_lista} className="action-button action-button-secondary !px-3 !text-[#a64220] disabled:opacity-50" title={canClear ? 'Limpar destinatários' : 'A campanha está em operação'} data-testid="button-clear-recipients"><Trash2 size={15} /> <span className="hidden sm:inline">{confirmClear ? 'Confirmar limpeza' : 'Limpar lista'}</span></button>
          {confirmClear && (
            <ScrollConfirmation className="mt-3 basis-full">
              <div className="rounded-xl border-2 border-[#efc9ba] bg-[#fff3ee] px-4 py-4 text-xs leading-5 text-[#8e3a20]" role="alertdialog" aria-labelledby="clear-recipients-confirmation-title" id="clear-recipients-confirmation" data-testid="status-clear-recipients-confirmation">
                <p id="clear-recipients-confirmation-title"><strong>Remover os {formatNumber(summary?.total)} destinatários desta campanha?</strong> Esta ação não pode ser desfeita. Use “Confirmar limpeza” para continuar.</p>
                <button type="button" onClick={onCancelClear} className="action-button action-button-secondary mt-3 !px-3" data-testid="button-cancel-clear-recipients">Cancelar</button>
              </div>
            </ScrollConfirmation>
          )}
        </div>
      </div>
      {summary?.reputacao_avaliacao?.aviso_ativo && (
        <div
          className="mt-5 rounded-xl border-2 border-[#e8c56f] bg-[#fff9e9] px-4 py-3 text-xs leading-5 text-[#74561c]"
          role="status"
          data-testid="status-campaign-reputation-warning"
        >
          <p className="font-extrabold text-[#74561c]">Atenção à reputação desta campanha</p>
          <p className="mt-1">
            Avaliação {summary.reputacao_avaliacao.periodo_inicio
              ? `desde a retomada em ${formatDate(summary.reputacao_avaliacao.periodo_inicio)}`
              : 'desde o início da campanha'}; este aviso não pausa o envio.
          </p>
          <p className="mt-2 font-mono text-[10px]">
            Bounce permanente: {formatNumber(summary.reputacao_avaliacao.bounce.quantidade)}/{formatNumber(summary.reputacao_avaliacao.total_enviado)} ({formatPercentage(summary.reputacao_avaliacao.bounce.percentual)}; alerta a partir de {formatPercentage(summary.reputacao_avaliacao.bounce.limite_percentual)}).
            {' '}Reclamações: {formatNumber(summary.reputacao_avaliacao.reclamacao.quantidade)}/{formatNumber(summary.reputacao_avaliacao.total_entregue)} entregues ({formatPercentage(summary.reputacao_avaliacao.reclamacao.percentual)}; alerta a partir de {formatPercentage(summary.reputacao_avaliacao.reclamacao.limite_percentual)}).
          </p>
        </div>
      )}
      {error ? (
        <div className="mt-5 flex items-start gap-3 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-sm leading-5 text-[#a64220]" data-testid="status-recipient-summary-error"><CircleAlert size={17} className="mt-0.5 shrink-0" /><span>{error}</span></div>
      ) : loading ? (
        <div className="mt-5 grid gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">{Array.from({ length: 7 }).map((_, index) => <div key={index} className="skeleton h-16 rounded-xl" />)}</div>
      ) : (
        <>
          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-8">
            {statusRows.map((row) => (
              <div key={row.key} className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-3" data-testid={`recipient-status-${row.key}`}>
                <div className="flex items-center gap-2"><span className={`h-2 w-2 rounded-full ${row.dot}`} /><span className="text-[11px] font-bold text-[#6d7180]">{row.label}</span></div>
                <strong className={`mt-2 block text-xl font-extrabold tabular-nums tracking-[-.05em] ${row.tone}`}>{formatNumber(summary?.status[row.key])}</strong>
              </div>
            ))}
            <div className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-3" data-testid="recipient-status-excluidos">
              <div className="flex items-center gap-2"><span className="h-2 w-2 rounded-full bg-[#263044]" /><span className="text-[11px] font-bold text-[#6d7180]">Excluídos</span></div>
              <strong className="mt-2 block text-xl font-extrabold tabular-nums tracking-[-.05em] text-[#263044]">{formatNumber(summary?.excluidos)}</strong>
            </div>
          </div>
          <CampaignMissingDateNotice summary={summary} />
          <div className="mt-5 rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-4" data-testid="panel-email-engagement">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-extrabold text-[#263044]">Resultados do envio</h3>
                <p className="mt-1 text-xs text-[#7d7e87]">Enviados usam o total da lista; entregues e bounces usam enviados; abertura, clique, reclamação e descadastro usam entregues.</p>
                <p className="mt-1 text-xs text-[#7d7e87]">O status atual mostra a situação de agora; a entrega confirmada em algum momento inclui quem recebeu a mensagem antes de mudar para bounce.</p>
                <MetricFreshness calculadoEm={summary?.metricas_email_calculado_em} warnAfterMs={campaignMetricFreshnessWarnAfterMs(campaignStatus)} testId="status-campaign-email-metrics-freshness" />
                <MetricFreshness calculadoEm={summary?.metricas_email_lembrete_calculado_em} warnAfterMs={campaignMetricFreshnessWarnAfterMs(campaignStatus)} testId="status-campaign-reminder-metrics-freshness" />
              </div>
            </div>
            {!summary?.metricas_email_calculado_em && (
              <p className="mt-4 rounded-lg border border-[#e5ddd0] bg-[#fffdf9] px-3 py-2.5 text-xs text-[#6d7180]" role="status" data-testid="status-campaign-email-metrics-calculating">
                Calculando métricas do envio; os valores aparecem após a primeira atualização.
              </p>
            )}
            {emailMetrics.length > 0 && (
              <>
                <div className="mt-4 rounded-xl border border-[#263044] bg-[#263044] p-5 text-[#fffaf6]" data-testid="recipient-email-metric-cliques">
                  <span className="font-mono text-[10px] font-bold uppercase tracking-[.12em] text-[#d7ef56]">Indicador principal · Cliques únicos</span>
                  <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
                    <strong className="text-4xl font-extrabold tabular-nums tracking-[-.07em]">{formatNumber(summary?.metricas_email?.cliques.quantidade)}</strong>
                    <span className="rounded-full bg-[#d7ef56] px-3 py-1.5 text-xs font-extrabold text-[#263044]">{formatPercentage(summary?.metricas_email?.cliques.percentual ?? 0)} sobre entregues</span>
                  </div>
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {emailMetrics.filter((item) => item.key !== 'cliques').map((item) => (
                    <div key={item.key} className="rounded-xl border border-[#e5ddd0] bg-[#fffdf9] p-3" data-testid={`recipient-email-metric-${item.key}`}>
                      <span className="text-[11px] font-bold text-[#6d7180]">{item.label}</span>
                      <div className="mt-2 flex items-baseline justify-between gap-2">
                        <strong className="text-xl font-extrabold tabular-nums tracking-[-.05em] text-[#263044]">{formatNumber(item.metric.quantidade)}</strong>
                        <span className="text-right font-mono text-[10px] text-[#7d7e87]">{formatPercentage(item.metric.percentual)} sobre {item.base}</span>
                      </div>
                    </div>
                  ))}
                </div>
                <p className="mt-3 rounded-lg border border-[#e5ddd0] bg-[#fffdf9] px-3 py-2.5 text-[11px] leading-5 text-[#6d7180]" data-testid="note-open-rate-limit">
                  Aberturas podem ser infladas pelo Apple Mail Privacy Protection e pelo pré-carregamento do Gmail. Use-as para comparar campanhas, não como medida de interesse real.
                </p>
              </>
            )}
          </div>
           <div className="mt-5 rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-4" data-testid="panel-reputation-metrics">
             <div className="flex items-start justify-between gap-3">
               <div>
                 <h3 className="text-sm font-extrabold text-[#263044]">Sinais de reputação</h3>
                    <p className="mt-1 text-xs leading-5 text-[#7d7e87]">Bounce permanente é calculado sobre enviados; reclamações, sobre entregas confirmadas. Estes números são acumulados; os limites do alerta local aparecem em cada cartão. Após uma retomada, a pausa automática avalia só o período atual. Referências externas atribuídas à SES: revisão a partir de 5% / 0,1% e pausa possível a partir de 10% / 0,5%; a SES usa uma janela dinâmica própria.</p>
               </div>
               <ShieldCheck size={16} className="text-[#247b79]" />
             </div>
             <div className="mt-4 grid gap-3 sm:grid-cols-2">
               {reputationMetrics.map((item) => {
                 const tone = reputationTone(item.metric.percentual, item.metric.limite_percentual);
                   const denominator = item.denominator;
                  const denominatorLabel = item.key === 'bounce' ? 'enviados' : 'entregues';
                 return (
                   <div key={item.key} className={`rounded-xl border p-4 ${tone.card}`} data-testid={`recipient-reputation-${item.key}`}>
                     <div className="flex items-start justify-between gap-3">
                       <div>
                         <span className="text-xs font-extrabold text-[#263044]">{item.label}</span>
                         <p className="mt-1 text-[11px] leading-4 text-[#6d7180]">{item.description}</p>
                       </div>
                        <span className="shrink-0 rounded-full bg-[#263044] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-[.08em] text-[#fffaf6]">alerta local {formatPercentage(item.metric.limite_percentual)}</span>
                     </div>
                     <div className="mt-4 flex items-end justify-between gap-3">
                       <div>
                         <strong className={`block text-3xl font-extrabold tabular-nums tracking-[-.07em] ${tone.value}`}>{formatPercentage(item.metric.percentual)}</strong>
                          <span className="mt-1 block text-[11px] text-[#6d7180]">{formatNumber(item.metric.quantidade)} ocorrência(s) em {formatNumber(denominator)} {denominatorLabel}</span>
                       </div>
                       <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${tone.badge}`}>{tone.label}</span>
                     </div>
                   </div>
                 );
               })}
             </div>
           </div>
          <div className="mt-5 rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-4">
             <div className="flex items-center justify-between gap-3"><div><h3 className="text-sm font-extrabold text-[#263044]">Recência: {summary?.data_referencia_rotulo || 'data de referência'}</h3><p className="mt-1 text-xs text-[#7d7e87]">Distribuição por {summary?.data_referencia_rotulo || 'data de referência'}.</p></div><Clock3 size={16} className="text-[#247b79]" /></div>
            <div className="mt-5 grid gap-4 md:grid-cols-2">
              {summary?.recencia.map((bucket) => (
                <div key={bucket.faixa}>
                  <div className="mb-1.5 flex justify-between gap-3 font-mono text-[9px] uppercase tracking-[.08em] text-[#7d7e87]"><span>{bucket.faixa}</span><span>{formatNumber(bucket.quantidade)}</span></div>
                  <div className="h-2 overflow-hidden rounded-full bg-[#e6ded3]"><div className="h-full rounded-full bg-[#247b79] transition-[width] duration-500" style={{ width: `${Math.max(bucket.quantidade > 0 ? 4 : 0, (bucket.quantidade / maxRecency) * 100)}%` }} /></div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
      {clearError && <div className="mt-4 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-xs text-[#a64220]" data-testid="status-clear-recipients-error">{clearError}</div>}
    </section>
  );
}

function CampaignRecipientsBlock({
  campaignId,
  campaignStatus,
  summary,
  loading,
  onClear,
  confirmClear,
  onCancelClear,
  canClear,
  clearPending,
  error,
  clearError,
}: {
  campaignId: string;
  campaignStatus?: CampaignStatus;
  summary?: CampaignRecipientSummary;
  loading: boolean;
  onClear: () => void;
  confirmClear: boolean;
  onCancelClear: () => void;
  canClear: boolean;
  clearPending: boolean;
  error?: string | null;
  clearError?: string | null;
}) {
  return (
    <section className="space-y-5" data-testid="campaign-recipients-block">
      <div>
        <p className="section-kicker">02 · Destinatários</p>
        <h2 className="mt-2 text-xl font-extrabold tracking-[-.05em] text-[#263044]" data-testid="text-campaign-recipients-heading">Quem receberá esta campanha?</h2>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-[#747783]">Importe a lista e confira o total, quantos receberão de fato, quantos estão na supressão e a distribuição por recência antes de montar a mensagem.</p>
      </div>
      <ImportPanel campaignId={campaignId} />
      <RecipientSummaryPanel
        summary={summary}
        campaignStatus={campaignStatus}
        loading={loading}
        onClear={onClear}
        confirmClear={confirmClear}
        onCancelClear={onCancelClear}
        canClear={canClear}
        clearPending={clearPending}
        error={error}
        clearError={clearError}
      />
    </section>
  );
}

function SendQuotaPanel({ campaign }: { campaign: Campaign }) {
  const hourSent = campaign.enviados_hora ?? 0;
  const daySent = campaign.enviados_dia ?? 0;
  const quotaRows = [
    { label: 'Hora corrente', sent: hourSent, cap: campaign.teto_hora },
    { label: 'Dia corrente', sent: daySent, cap: campaign.teto_dia },
  ];
  const formatRate = (value: number | null | undefined) =>
    value == null ? null : `${(value * 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
  const pauseMessages: Record<string, string> = {
    fora_da_janela: 'A janela diária de envio está fechada.',
    teto_hora: 'O teto de envios desta hora foi atingido.',
    teto_dia: 'O teto de envios deste dia foi atingido.',
    campanha_pausada: campaign.pausa_motivo?.trim() || 'A campanha foi pausada e precisa ser retomada manualmente.',
  };
  const nextSendAt = campaign.proximo_envio_em
    ? new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(campaign.proximo_envio_em))
    : null;

  return (
    <div className="mt-5 rounded-2xl border border-[#e5ddd0] bg-[#fbf9f5] p-4 sm:p-5" data-testid="panel-send-quota">
      <div className="mb-4 flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
        <div>
          <p className="section-kicker">Controle de rampa</p>
          <h3 className="mt-2 text-base font-extrabold tracking-[-.04em] text-[#263044]">Enviado na hora e no dia de São Paulo</h3>
        </div>
        <span className="font-mono text-[9px] uppercase tracking-[.12em] text-[#989498]">Contagem atualizada ao abrir</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {quotaRows.map((row) => {
          const percentage = row.cap && row.cap > 0 ? Math.min(100, (row.sent / row.cap) * 100) : 0;
          return (
            <div key={row.label} className="rounded-xl border border-[#e5ddd0] bg-[#f8f3ec] p-4" data-testid={`quota-${row.label === 'Hora corrente' ? 'hour' : 'day'}`}>
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-bold text-[#565c6a]">{row.label}</span>
                <span className="font-mono text-[10px] text-[#7d7e87]">
                  {formatNumber(row.sent)} / {row.cap && row.cap > 0 ? formatNumber(row.cap) : 'sem teto'}
                </span>
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#e6ded3]">
                <div className="h-full rounded-full bg-[#247b79] transition-[width] duration-500" style={{ width: `${row.cap ? Math.max(row.sent > 0 ? 3 : 0, percentage) : 0}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-3 text-[10px] text-[#777984]">
        {campaign.pausa_taxa_bounce != null && `Bounce ${formatRate(campaign.pausa_taxa_bounce)}`}
        {campaign.pausa_taxa_bounce != null && campaign.pausa_taxa_reclamacao != null && ' · '}
        {campaign.pausa_taxa_reclamacao != null && `Reclamações ${formatRate(campaign.pausa_taxa_reclamacao)}`}
      </p>
      {campaign.motivo_parada_envio && (
        <div className="mt-4 rounded-xl border border-[#efc9ba] bg-[#fff7f2] px-4 py-3 text-xs text-[#7c3c27]" role="status" data-testid="send-stop-diagnostic">
          <p className="font-bold">{pauseMessages[campaign.motivo_parada_envio] ?? 'O envio está temporariamente parado.'}</p>
          <p className="mt-1 leading-5">
            {nextSendAt
              ? `Retomada estimada: ${nextSendAt} (horário de São Paulo).`
              : 'Não há horário automático previsto para retomar.'}
          </p>
        </div>
      )}
    </div>
  );
}

function CampaignJourney({
  campaign,
  recipientSummary,
  recipientsLoading,
}: {
  campaign: Campaign;
  recipientSummary?: CampaignRecipientSummary;
  recipientsLoading: boolean;
}) {
  const recipientCount = recipientSummary?.total_na_lista ?? recipientSummary?.total ?? 0;
  const recipientCountKnown = !recipientsLoading && recipientSummary != null;
  const testRequired = recipientCountKnown && recipientCount > CAMPAIGN_TEST_REQUIRED_ABOVE_RECIPIENTS;
  const blocks = normalizeEmailBlocks(campaign.corpo);
  const scheduledAt = campaign.agendada_para && !Number.isNaN(Date.parse(campaign.agendada_para))
    ? formatDate(campaign.agendada_para)
    : null;
  const scheduledStatus = ['agendada', 'enviando', 'pausada', 'concluida', 'cancelada'].includes(campaign.status);
  const steps = [
    {
      title: `Destinatários importados${recipientsLoading ? '' : ` — ${formatNumber(recipientCount)}`}`,
      done: recipientCount > 0,
      detail: recipientsLoading ? 'Consultando a lista atual.' : recipientCount > 0 ? 'A lista tem destinatários prontos para a campanha.' : 'Importe ao menos um destinatário.',
    },
    {
      title: `Conteúdo montado — ${formatNumber(blocks.length)} ${blocks.length === 1 ? 'bloco' : 'blocos'}`,
      done: blocks.length > 0,
      detail: blocks.length > 0 ? 'O conteúdo da mensagem está montado.' : 'Adicione pelo menos um bloco ao e-mail.',
    },
    {
      title: !recipientCountKnown
        ? 'Teste de conteúdo'
        : testRequired
          ? 'Teste obrigatório'
          : 'Teste opcional',
      done: campaign.teste_enviado || (recipientCountKnown && !testRequired),
      detail: campaign.teste_enviado_em
        ? `Enviado em ${formatDate(campaign.teste_enviado_em)}.`
        : !recipientCountKnown
          ? 'Aguardando a contagem importada para definir se o teste é obrigatório.'
          : testRequired
            ? `Envie e confirme um teste para os ${formatNumber(recipientCount)} destinatários importados.`
            : 'Opcional para campanhas com até 50 destinatários importados.',
    },
    {
      title: 'Agendamento definido',
      done: Boolean(scheduledAt),
      detail: scheduledAt ? `Definido para ${scheduledAt}.` : 'Escolha uma data e hora no bloco 05.',
    },
    {
      title: 'Agendada',
      done: scheduledStatus,
      detail: scheduledStatus ? `Estado atual: ${statusLabels[campaign.status] ?? campaign.status}.` : 'Confirme o agendamento depois de revisar a lista.',
    },
  ];

  return (
    <section className="panel p-5 sm:p-6" aria-labelledby="campaign-journey-title" data-testid="panel-campaign-journey">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
        <div>
          <p className="section-kicker">Jornada da campanha</p>
          <h2 id="campaign-journey-title" className="mt-2 text-lg font-extrabold tracking-[-.04em] text-[#263044]">O que falta para disparar?</h2>
        </div>
        <span className="font-mono text-[9px] uppercase tracking-[.1em] text-[#92939a]">Atualizada com o estado atual</span>
      </div>
      <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {steps.map((step, index) => (
          <li key={step.title} className={`rounded-xl border p-3 ${step.done ? 'border-[#cfe4c7] bg-[#f2f8ee]' : 'border-[#e5ddd0] bg-[#f8f3ec]'}`} data-testid={`journey-step-${index + 1}`}>
            <div className="flex items-start gap-2">
              {step.done ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-[#417846]" /> : <CircleAlert size={15} className="mt-0.5 shrink-0 text-[#b47b1c]" />}
              <div className="min-w-0">
                <p className="text-xs font-extrabold leading-5 text-[#263044]">{step.title}</p>
                <p className="mt-1 text-[10px] leading-4 text-[#777984]">{step.detail}</p>
              </div>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

const campaignAuditActionLabels: Record<string, string> = {
  campaign_created: 'Campanha criada',
  campaign_scheduled: 'Campanha agendada',
  campaign_paused: 'Campanha pausada',
  campaign_resumed: 'Campanha retomada',
  campaign_cancelled: 'Campanha cancelada',
  campaign_reopened: 'Campanha reaberta como rascunho',
  campaign_auto_paused: 'Pausa automática',
  campaign_test_sent: 'Teste enviado',
  campaign_updated: 'Campanha atualizada',
  campaign_deleted: 'Campanha excluída',
  campaign_import_started: 'Importação iniciada',
  campaign_recipients_excluded: 'Destinatários excluídos',
  campaign_recipients_restored: 'Destinatários restaurados',
};

const campaignAuditStatusLabels: Record<string, string> = {
  rascunho: 'Rascunho',
  agendada: 'Agendada',
  enviando: 'Enviando',
  pausada: 'Pausada',
  concluida: 'Concluída',
  cancelada: 'Cancelada',
};

const campaignFieldLabels: Record<string, string> = {
  nome: 'Nome',
  assunto: 'Assunto',
  remetente_nome: 'Nome do remetente',
  remetente_email: 'E-mail do remetente',
  reply_to: 'Responder para',
  preheader: 'Preheader',
  corpo: 'Conteúdo',
  corpo_lembrete: 'Conteúdo do lembrete',
};

function campaignAuditDescription(event: CampaignAuditEvent): string | null {
  const metadata = event.metadata ?? {};
  const from = typeof metadata.from_status === 'string'
    ? campaignAuditStatusLabels[metadata.from_status] ?? metadata.from_status
    : null;
  const to = typeof metadata.to_status === 'string'
    ? campaignAuditStatusLabels[metadata.to_status] ?? metadata.to_status
    : null;

  switch (event.action) {
    case 'campaign_created':
      return 'Campanha criada pela equipe.';
    case 'campaign_scheduled':
      return typeof metadata.scheduled_for === 'string'
        ? `Disparo programado para ${formatDate(metadata.scheduled_for)}.`
        : typeof metadata.scheduled_at === 'string'
          ? `Agendamento definido em ${formatDate(metadata.scheduled_at)}.`
        : 'O agendamento foi registrado.';
    case 'campaign_paused':
      return from && to ? `${from} → ${to}.` : 'Pausa manual registrada.';
    case 'campaign_resumed':
      return from && to ? `${from} → ${to}.` : 'Retomada do envio registrada.';
    case 'campaign_cancelled':
      if (from && to) {
        const inFlight = typeof metadata.in_flight_recipients === 'number'
          ? metadata.in_flight_recipients
          : 0;
        return `${from} → ${to}.${inFlight > 0 ? ` ${inFlight} destinatário(s) já estavam em processamento e podem concluir.` : ''}`;
      }
      return 'Cancelamento registrado.';
    case 'campaign_reopened':
      return 'Nenhum envio foi registrado; a campanha voltou para rascunho.';
    case 'campaign_auto_paused': {
      const reason = typeof metadata.reason === 'string' ? metadata.reason : '';
      const bounce = typeof metadata.bounce_rate === 'number'
        ? `Bounce ${(metadata.bounce_rate * 100).toFixed(2)}%`
        : '';
      const complaint = typeof metadata.complaint_rate === 'number'
        ? `reclamações ${(metadata.complaint_rate * 100).toFixed(2)}%`
        : '';
      const metrics = [bounce, complaint].filter(Boolean).join(' · ');
      return [reason, metrics].filter(Boolean).join(' · ') || 'Regra automática de reputação.';
    }
    case 'campaign_test_sent':
      return 'E-mail de teste enviado para o endereço da sessão.';
    case 'campaign_updated': {
      const fields = Array.isArray(metadata.updated_fields)
        ? metadata.updated_fields.filter((value): value is string => typeof value === 'string')
        : [];
      return fields.length > 0
        ? `Campos alterados: ${fields.map((field) => campaignFieldLabels[field] ?? field.replaceAll('_', ' ')).join(', ')}.`
        : 'Alterações salvas.';
    }
    case 'campaign_import_started':
      return metadata.deduplicate_phone === true
        ? 'Importação CSV iniciada com deduplicação por telefone.'
        : 'Importação CSV iniciada.';
    case 'campaign_deleted':
      return 'Campanha removida.';
    default:
      return null;
  }
}

function AuditTimeline({ events, loading, error, onRetry }: { events?: CampaignAuditEvent[]; loading: boolean; error: boolean; onRetry: () => void }) {
  if (loading) {
    return <section className="panel p-6 sm:p-8" data-testid="status-campaign-audit-loading"><div className="skeleton h-3 w-24 rounded-full" /><div className="skeleton mt-4 h-7 w-48 rounded-lg" /><div className="mt-7 space-y-5">{[1, 2, 3].map((item) => <div key={item} className="skeleton h-14 rounded-xl" />)}</div></section>;
  }
  if (error) {
    return <section className="rounded-2xl border border-[#efc9ba] bg-[#fff0e9] p-6" data-testid="status-campaign-audit-error"><div className="flex items-center gap-2 text-[#a64220]"><CircleAlert size={17} /><strong className="text-sm">O histórico não carregou.</strong></div><button type="button" onClick={onRetry} className="action-button action-button-secondary mt-4" data-testid="button-campaign-audit-retry"><RefreshCw size={14} /> Tentar novamente</button></section>;
  }
  return (
    <section className="panel p-6 sm:p-8" data-testid="panel-campaign-audit">
      <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
        <div>
          <p className="section-kicker">Rastro operacional</p>
          <h2 className="mt-2 text-2xl font-extrabold tracking-[-.06em] text-[#263044]">Histórico da campanha</h2>
        </div>
        <span className="font-mono text-[9px] uppercase tracking-[.12em] text-[#979198]" data-testid="text-campaign-audit-count">
          {events?.length ?? 0} eventos
        </span>
      </div>
      {events && events.length > 0 ? (
        <ol className="mt-7 ml-2 border-l border-[#ded5c8]">
          {events.map((event) => {
            const description = [
              campaignAuditDescription(event),
              auditExtraDescription(event.action, event.metadata ?? {}),
            ].filter(Boolean).join(' · ') || null;
            return (
              <li key={event.id} className="relative pb-7 pl-7 last:pb-0" data-testid={`row-campaign-audit-${event.id}`}>
                <span className="absolute -left-[7px] top-1 h-3 w-3 rounded-full border-2 border-[#fbf9f5] bg-[#e96527] shadow-[0_0_0_1px_#e96527]" />
                <div className="flex flex-col justify-between gap-1 sm:flex-row sm:items-start">
                  <div>
                    <p className="text-sm font-extrabold text-[#263044]" data-testid={`text-campaign-audit-action-${event.id}`}>
                      {campaignAuditActionLabels[event.action] ?? 'Atividade registrada'}
                    </p>
                    <p className="mt-1 text-xs text-[#6d7180]">
                      por <strong className="font-bold text-[#42495b]">{event.actor_name || event.actor_email || 'Equipe Amo'}</strong>
                      {event.actor_email && event.actor_name ? ` · ${event.actor_email}` : ''}
                    </p>
                  </div>
                  <time className="font-mono text-[9px] uppercase tracking-[.08em] text-[#9a9492]" dateTime={event.created_at}>
                    {formatDate(event.created_at)}
                  </time>
                </div>
                {description && (
                  <p className="mt-3 rounded-lg bg-[#f8f3ec] px-3 py-2 text-xs leading-5 text-[#7b7780]" data-testid={`text-campaign-audit-metadata-${event.id}`}>
                    {description}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <div className="mt-6 rounded-xl border border-dashed border-[#cdbfae] bg-[#f8f3ec] px-5 py-8 text-center text-sm text-[#7d7e87]" data-testid="empty-campaign-audit">
          Ainda não há eventos registrados.
        </div>
      )}
    </section>
  );
}

export function NewCampaignPage({ user }: { user: SessionUser }) {
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const createDraft = useCreateCampaignDraft();
  const clearRecipients = useClearCampaignRecipients();
  const [confirmClearRecipients, setConfirmClearRecipients] = useState(false);
  const draftCreationStarted = useRef(false);
  const draftId = createDraft.data?.id ?? '';
  const recipientSummaryQuery = useGetCampaignRecipientSummary(draftId, {
    query: {
      enabled: Boolean(draftId),
      queryKey: getGetCampaignRecipientSummaryQueryKey(draftId),
    },
  });

  useEffect(() => {
    if (draftCreationStarted.current) return;
    draftCreationStarted.current = true;
    createDraft.mutate(
      { data: {} },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
        },
      },
    );
  }, [createDraft.mutate, queryClient]);

  const clearCurrentDraftRecipients = () => {
    if (!draftId) return;
    if (!confirmClearRecipients) {
      setConfirmClearRecipients(true);
      return;
    }
    clearRecipients.mutate(
      { campaignId: draftId },
      {
        onSuccess: () => {
          setConfirmClearRecipients(false);
          queryClient.invalidateQueries({
            queryKey: getGetCampaignRecipientSummaryQueryKey(draftId),
          });
          queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
        },
      },
    );
  };

  return (
    <Shell user={user} title="Nova campanha" eyebrow="Campanhas / Criar" mobileNavOpen={mobileNavOpen} setMobileNavOpen={setMobileNavOpen}>
      <div className="mx-auto max-w-4xl animate-rise-in-delay">
        <div className="mb-7 flex items-center gap-3"><Link href="/" className="action-button action-button-secondary !px-3" data-testid="link-back-campaigns"><ArrowLeft size={15} /></Link><div><p className="text-sm font-bold text-[#263044]">Voltar para a lista</p><p className="mt-1 text-xs text-[#85858b]">O rascunho é criado automaticamente para permitir uploads antes de salvar os campos.</p></div></div>
        {createDraft.data ? (
          <CampaignForm
            key={createDraft.data.id}
            draftId={createDraft.data.id}
            recipientSection={
              <CampaignRecipientsBlock
                campaignId={draftId}
                campaignStatus={createDraft.data.status}
                summary={recipientSummaryQuery.data}
                loading={recipientSummaryQuery.isLoading}
                onClear={clearCurrentDraftRecipients}
                confirmClear={confirmClearRecipients}
                onCancelClear={() => setConfirmClearRecipients(false)}
                canClear={Boolean(draftId)}
                clearPending={clearRecipients.isPending}
                error={recipientSummaryQuery.error ? getErrorMessage(recipientSummaryQuery.error, 'Não foi possível carregar o resumo dos destinatários.') : null}
                clearError={clearRecipients.error ? getErrorMessage(clearRecipients.error, 'Não foi possível limpar os destinatários.') : null}
              />
            }
            onSaved={(campaign) => {
              void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
              setLocation(`/campaigns/${campaign.id}`);
            }}
          />
        ) : (
          <div className="rounded-2xl border border-[#e5ddd0] bg-white p-6" role={createDraft.isError ? 'alert' : 'status'}>
            <div className="flex items-center gap-3 text-sm font-semibold text-[#263044]">
              {createDraft.isPending ? <LoaderCircle size={17} className="animate-spin text-[#d35f2a]" /> : <CircleAlert size={17} className="text-[#d35f2a]" />}
              {createDraft.isError ? 'Não foi possível iniciar o rascunho.' : 'Preparando um rascunho para esta campanha…'}
            </div>
            {createDraft.isError && (
              <>
                <p className="mt-3 whitespace-pre-wrap text-xs leading-5 text-[#6d7180]">
                  {getDetailedFailureMessage(createDraft.error, 'Falha ao criar o rascunho.', 'Tente novamente. O rascunho ainda não foi criado.')}
                </p>
                <button
                  type="button"
                  onClick={() => createDraft.mutate({ data: {} }, {
                    onSuccess: () => {
                      void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
                    },
                  })}
                  disabled={createDraft.isPending}
                  className="action-button action-button-secondary mt-4"
                  data-testid="button-retry-create-draft"
                >
                  <RefreshCw size={14} /> Tentar novamente
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </Shell>
  );
}

export function CampaignDetailPage({ user, campaignId }: { user: SessionUser; campaignId: string }) {
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const safetyModeQuery = useGetSafetyMode({
    query: { queryKey: getGetSafetyModeQueryKey() },
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClearRecipients, setConfirmClearRecipients] = useState(false);
  const [confirmReputationResume, setConfirmReputationResume] = useState(false);
  const campaignQuery = useGetCampaign(campaignId, {
    query: {
      enabled: Boolean(campaignId),
      queryKey: getGetCampaignQueryKey(campaignId),
      refetchInterval: (query) =>
        query.state.data?.status === CampaignStatus.enviando ? 15000 : false,
    },
  });
  const auditQuery = useGetCampaignAudit(campaignId, {
    query: {
      enabled: Boolean(campaignId),
      queryKey: getGetCampaignAuditQueryKey(campaignId),
    },
  });
  const recipientSummaryQuery = useGetCampaignRecipientSummary(campaignId, {
    query: {
      enabled: Boolean(campaignId),
      queryKey: getGetCampaignRecipientSummaryQueryKey(campaignId),
      refetchInterval: () => {
        if (campaignQuery.data?.status === CampaignStatus.enviando) return 15000;
        if (campaignQuery.data?.status === CampaignStatus.pausada) return 60000;
        return false;
      },
    },
  });
  const [exclusionOffset, setExclusionOffset] = useState(0);
  const exclusionQuery = useCampaignExclusionOverview(campaignId, exclusionOffset, campaignQuery.data?.status);
  const deleteCampaign = useDeleteCampaign();
  const clearRecipients = useClearCampaignRecipients();
  const sendTest = useSendCampaignTest();
  const scheduleCampaign = useScheduleCampaign();
  const pauseCampaign = usePauseCampaign();
  const resumeCampaign = useResumeCampaign();
  const cancelCampaign = useCancelCampaign();
  const [testSent, setTestSent] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [operationSuccess, setOperationSuccess] = useState<string | null>(null);
  const [scheduleConfirmation, setScheduleConfirmation] = useState('');
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);
  const campaign = campaignQuery.data;
  const isReputationPause = Boolean(
    campaign?.status === CampaignStatus.pausada &&
    campaign.pausa_motivo?.startsWith('Pausa automática:'),
  );

  const clearCurrentRecipients = () => {
    if (!confirmClearRecipients) {
      setConfirmClearRecipients(true);
      return;
    }
    clearRecipients.mutate(
      { campaignId },
      {
        onSuccess: () => {
          setConfirmClearRecipients(false);
          queryClient.invalidateQueries({ queryKey: getGetCampaignRecipientSummaryQueryKey(campaignId) });
          queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
        },
      },
    );
  };

  const deleteCurrent = () => {
    deleteCampaign.mutate({ campaignId }, {
      onSuccess: () => {
        queryClient.removeQueries({ queryKey: getGetCampaignQueryKey(campaignId) });
        queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
        setLocation('/');
      },
    });
  };

  const sendCampaignTest = () => {
    setTestSent(false);
    setOperationError(null);
    setOperationSuccess(null);
    sendTest.mutate(
      { campaignId },
      {
        onSuccess: () => {
          setTestSent(true);
          setOperationError(null);
          setOperationSuccess('Teste enviado com sucesso para o e-mail da sua sessão.');
          queryClient.invalidateQueries({ queryKey: getGetCampaignQueryKey(campaignId) });
          queryClient.invalidateQueries({ queryKey: getGetCampaignAuditQueryKey(campaignId) });
        },
        onError: () => setOperationSuccess(null),
      },
    );
  };

  const changeCampaignStatus = (
    status: 'pausada' | 'enviando',
    confirmReputation = false,
  ) => {
    setOperationError(null);
    setOperationSuccess(null);
    const onSuccess = (updated: Campaign) => {
      queryClient.setQueryData(getGetCampaignQueryKey(campaignId), updated);
      queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetCampaignAuditQueryKey(campaignId) });
      void queryClient.invalidateQueries({ queryKey: getGetCampaignRecipientSummaryQueryKey(campaignId) });
      void queryClient.invalidateQueries({ queryKey: getGetCampaignExclusionsQueryKey(campaignId) });
      setOperationError(null);
      setOperationSuccess(status === 'pausada' ? 'Envio pausado. A data, o motivo e o usuário responsável foram registrados.' : 'Envio retomado com sucesso.');
      if (status === 'enviando') setConfirmReputationResume(false);
    };
    const onError = (error: unknown) => {
      setOperationSuccess(null);
      setOperationError(getErrorMessage(error, 'Não foi possível alterar o estado da campanha.'));
      void queryClient.invalidateQueries({ queryKey: getGetCampaignQueryKey(campaignId) });
      void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
    };
    if (status === 'pausada') {
      pauseCampaign.mutate({ campaignId }, { onSuccess, onError });
    } else {
      resumeCampaign.mutate(
        { campaignId, data: { confirmar_reputacao: confirmReputation } },
        { onSuccess, onError },
      );
    }
  };

  const requestCampaignResume = () => {
    if (isReputationPause) {
      setOperationError(null);
      setConfirmReputationResume(true);
      return;
    }
    changeCampaignStatus('enviando');
  };

  const cancelCurrentCampaign = () => {
    setOperationError(null);
    setOperationSuccess(null);
    cancelCampaign.mutate(
      { campaignId },
      {
        onSuccess: (updated) => {
          queryClient.setQueryData(getGetCampaignQueryKey(campaignId), updated);
          queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
          setOperationError(null);
          setOperationSuccess(campaignCancelSuccessMessage(updated.status));
          queryClient.invalidateQueries({ queryKey: getGetCampaignAuditQueryKey(campaignId) });
        },
        onError: (error) => {
          setOperationSuccess(null);
          setOperationError(getErrorMessage(error, 'Não foi possível cancelar ou reabrir a campanha.'));
          void queryClient.invalidateQueries({ queryKey: getGetCampaignQueryKey(campaignId) });
          void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
          void queryClient.invalidateQueries({ queryKey: getGetCampaignRecipientSummaryQueryKey(campaignId) });
        },
      },
    );
  };

  const openScheduleDialog = (latestCampaign: Campaign) => {
    setOperationError(null);
    setOperationSuccess(null);
    if (latestCampaign.status !== 'rascunho') {
      setOperationError(
        latestCampaign.status === 'cancelada'
          ? 'Reabra a campanha como rascunho antes de agendar. Campanhas que já tiveram envios são terminais.'
          : 'Somente campanhas em rascunho podem ser agendadas.',
      );
      return;
    }
    if (!latestCampaign.agendada_para || Number.isNaN(Date.parse(latestCampaign.agendada_para)) || Date.parse(latestCampaign.agendada_para) <= Date.now()) {
      setOperationError('O agendamento precisa estar no futuro.');
      return;
    }
    const latestReminderBlocks = normalizeEmailBlocks(latestCampaign.corpo_lembrete ?? []);
    const latestReminder = reminderState(latestCampaign.assunto_lembrete ?? '', latestReminderBlocks, latestCampaign.assunto);
    if (latestReminder.incomplete) {
      setOperationError('O lembrete está incompleto: informe um assunto diferente e um corpo com pelo menos um bloco, ou limpe os dois para removê-lo.');
      return;
    }
    if (latestReminder.complete && (latestCampaign.lembrete_horas < 24 || latestCampaign.lembrete_horas > 168)) {
      setOperationError('Revise o intervalo do lembrete: ele precisa ficar entre 24 e 168 horas.');
      return;
    }
    const mainContentError = validateEmailBlocks(normalizeEmailBlocks(latestCampaign.corpo));
    const reminderContentError = validateEmailBlocks(latestReminderBlocks);
    if (mainContentError || reminderContentError) {
      setOperationError(mainContentError ?? reminderContentError ?? 'Revise os links do conteúdo antes de agendar.');
      return;
    }
    const buttonDestinationErrors = validateEmailButtonDestinations(latestCampaign.corpo);
    if (buttonDestinationErrors.length > 0) {
      setOperationError(buttonDestinationErrors.map((issue) => issue.message).join(' '));
      return;
    }
    const listedTotal = recipientSummaryQuery.data?.total_na_lista;
    const total = recipientSummaryQuery.data?.receberao_de_fato;
    if (listedTotal == null || total == null) {
      setOperationError('Aguarde a contagem atual dos destinatários antes de agendar.');
      return;
    }
    if (listedTotal === 0) {
      setOperationError(noEligibleRecipientsScheduleMessage(recipientSummaryQuery.data));
      return;
    }
    setScheduleConfirmation(total > 5000 ? '' : String(total));
    setScheduleDialogOpen(true);
    requestAnimationFrame(() => {
      document.getElementById('dialog-schedule-confirmation')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const confirmSchedule = () => {
    const total = recipientSummaryQuery.data?.receberao_de_fato ?? 0;
    const importedRecipientCount =
      recipientSummaryQuery.data?.total_na_lista ??
      recipientSummaryQuery.data?.total ??
      0;
    if (importedRecipientCount === 0 || total === 0) {
      setOperationError(
        noEligibleRecipientsScheduleMessage(recipientSummaryQuery.data),
      );
      return;
    }
    if (
      importedRecipientCount > CAMPAIGN_TEST_REQUIRED_ABOVE_RECIPIENTS &&
      campaign?.teste_enviado !== true
    ) {
      setOperationError(campaignTestRequirementMessage(importedRecipientCount));
      return;
    }
    if (total > 5000 && scheduleConfirmation.trim() !== String(total)) {
      setOperationError(`Digite ${total} para confirmar o total que receberá o envio.`);
      return;
    }
    scheduleCampaign.mutate(
      { campaignId, data: { confirmacao_destinatarios: scheduleConfirmation.trim() } },
      {
        onSuccess: (updated) => {
          setScheduleDialogOpen(false);
          queryClient.setQueryData(getGetCampaignQueryKey(campaignId), updated);
          queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
          setOperationError(null);
          setOperationSuccess('Campanha agendada com sucesso.');
          queryClient.invalidateQueries({ queryKey: getGetCampaignAuditQueryKey(campaignId) });
        },
        onError: (error) => {
          setOperationSuccess(null);
          setOperationError(getErrorMessage(error, 'Não foi possível agendar a campanha.'));
        },
      },
    );
  };

  const scheduleConfirmationPanel = scheduleDialogOpen && (
    <div id="dialog-schedule-confirmation" className="mt-6 rounded-2xl border-2 border-[#d35f2a] bg-[#fff8ef] p-5 sm:p-6" role="dialog" aria-labelledby="schedule-confirmation-title" data-testid="dialog-schedule-confirmation">
      <p className="section-kicker text-[#a64220]">Confirmação de agendamento</p>
      <h3 id="schedule-confirmation-title" className="mt-2 text-lg font-extrabold text-[#263044]">Revise o tamanho do disparo antes de continuar.</h3>
      <p className="mt-2 text-sm leading-6 text-[#6d7180]">Há <strong className="font-extrabold tabular-nums text-[#263044]">{formatNumber(recipientSummaryQuery.data?.total_na_lista)}</strong> destinatários na lista; <strong className="text-xl font-extrabold tabular-nums text-[#a64220]">{formatNumber(recipientSummaryQuery.data?.receberao_de_fato)}</strong> receberão de fato.</p>
      {safetyModeQuery.data && !safetyModeQuery.data.envio_liberado && (
        <div className="mt-5 grid gap-3 sm:grid-cols-2" data-testid="schedule-safety-counts">
          <div className="rounded-xl border border-[#cfe4c7] bg-[#f2f8ee] p-3"><strong className="block text-xl font-extrabold tabular-nums text-[#417846]">{formatNumber(recipientSummaryQuery.data?.permitidos_modo_teste)}</strong><span className="text-[11px] font-bold text-[#6d7180]">Liberados pela allowlist</span></div>
          <div className="rounded-xl border border-[#efc9ba] bg-[#fff0e9] p-3"><strong className="block text-xl font-extrabold tabular-nums text-[#a64220]">{formatNumber(recipientSummaryQuery.data?.bloqueados_modo_teste)}</strong><span className="text-[11px] font-bold text-[#6d7180]">Bloqueados pela allowlist</span></div>
        </div>
      )}
      {(recipientSummaryQuery.data?.total_na_lista ?? 0) > 0 && (recipientSummaryQuery.data?.receberao_de_fato ?? 0) === 0 && (
        <p className="mt-4 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-xs leading-5 text-[#a64220]" role="alert" data-testid="schedule-no-allowlisted-recipients">
          {noEligibleRecipientsScheduleMessage(recipientSummaryQuery.data)}
        </p>
      )}
      {(recipientSummaryQuery.data?.total_na_lista ?? 0) > CAMPAIGN_TEST_REQUIRED_ABOVE_RECIPIENTS && campaign?.teste_enviado !== true && (
        <p className="mt-4 rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-xs leading-5 text-[#a64220]" role="alert" data-testid="schedule-test-required">
          {campaignTestRequirementMessage(recipientSummaryQuery.data?.total_na_lista ?? 0)}
        </p>
      )}
      {(recipientSummaryQuery.data?.receberao_de_fato ?? 0) > 5000 ? (
        <label className="mt-5 block text-xs font-bold text-[#565c6a]">Digite {formatNumber(recipientSummaryQuery.data?.receberao_de_fato)} para confirmar<input value={scheduleConfirmation} onChange={(event) => setScheduleConfirmation(event.target.value.replace(/\D/g, ''))} inputMode="numeric" className="field-control mt-2" placeholder={String(recipientSummaryQuery.data?.receberao_de_fato)} data-testid="input-schedule-confirmation" /></label>
      ) : (
        <p className="mt-5 rounded-xl border border-[#e5ddd0] bg-[#fffdf9] px-4 py-3 text-xs leading-5 text-[#6d7180]">A confirmação é registrada com a contagem atual da lista.</p>
      )}
      <div className="mt-5 flex flex-col-reverse justify-end gap-3 sm:flex-row">
        <button type="button" onClick={() => setScheduleDialogOpen(false)} className="action-button action-button-secondary" data-testid="button-cancel-schedule-confirmation">Voltar</button>
        <button type="button" onClick={confirmSchedule} disabled={scheduleCampaign.isPending || (recipientSummaryQuery.data?.receberao_de_fato ?? 0) === 0 || ((recipientSummaryQuery.data?.total_na_lista ?? 0) > CAMPAIGN_TEST_REQUIRED_ABOVE_RECIPIENTS && campaign?.teste_enviado !== true) || ((recipientSummaryQuery.data?.receberao_de_fato ?? 0) > 5000 && scheduleConfirmation.trim() !== String(recipientSummaryQuery.data?.receberao_de_fato))} className="action-button action-button-primary" data-testid="button-confirm-schedule">{scheduleCampaign.isPending ? <><LoaderCircle size={16} className="animate-spin" /> Agendando...</> : <><CheckCircle2 size={16} /> Confirmar agendamento</>}</button>
      </div>
    </div>
  );
  const reputationResumePanel = confirmReputationResume && isReputationPause && campaign && (
    <ScrollConfirmation className="mt-5">
      <section
        className="rounded-2xl border-2 border-[#bd4f26] bg-[#fff3ee] p-5 sm:p-6"
        role="alertdialog"
        aria-labelledby="reputation-resume-title"
        data-testid="dialog-reputation-resume-confirmation"
      >
        <p className="section-kicker text-[#a64220]">Confirmação obrigatória</p>
        <h3 id="reputation-resume-title" className="mt-2 text-lg font-extrabold text-[#263044]">
          Esta campanha foi pausada por reputação.
        </h3>
        <p className="mt-2 text-sm leading-6 text-[#6d7180]">{campaign.pausa_motivo}</p>
        <ResumeDiagnostics
          rates={{ bounce: campaign.pausa_taxa_bounce, complaint: campaign.pausa_taxa_reclamacao }}
          reason={null}
          overview={exclusionQuery.data}
          loading={exclusionQuery.isLoading}
          error={exclusionQuery.isError}
          onRetry={() => { void exclusionQuery.refetch(); }}
        />
        <p className="mt-4 text-xs leading-5 text-[#7d6c6c]">
          Só retome depois de investigar a causa. Ao confirmar, o worker voltará a enviar para os destinatários pendentes.
        </p>
        <div className="mt-5 flex flex-col-reverse justify-end gap-3 sm:flex-row">
          <button
            type="button"
            onClick={() => setConfirmReputationResume(false)}
            className="action-button action-button-secondary"
            data-testid="button-cancel-reputation-resume"
          >
            Voltar
          </button>
          <button
            type="button"
            onClick={() => changeCampaignStatus('enviando', true)}
            disabled={resumeCampaign.isPending || exclusionQuery.isError || exclusionQuery.isFetching || !exclusionQuery.data}
            className="action-button action-button-danger disabled:opacity-50"
            data-testid="button-confirm-reputation-resume"
          >
            {resumeCampaign.isPending ? <><LoaderCircle size={15} className="animate-spin" /> Retomando...</> : 'Confirmar retomada'}
          </button>
        </div>
      </section>
    </ScrollConfirmation>
  );

  if (campaignQuery.isLoading) {
    return <Shell user={user} title="Campanha" eyebrow="Campanhas / Abrir" mobileNavOpen={mobileNavOpen} setMobileNavOpen={setMobileNavOpen}><div className="panel mx-auto max-w-4xl p-7" data-testid="status-campaign-detail-loading"><div className="skeleton h-5 w-48 rounded-full" /><div className="mt-7 grid gap-4 sm:grid-cols-2">{Array.from({ length: 8 }).map((_, index) => <div key={index} className="skeleton h-12 rounded-xl" />)}</div></div></Shell>;
  }
  if (campaignQuery.isError || !campaign) {
    return <Shell user={user} title="Campanha indisponível" eyebrow="Campanhas / Erro" mobileNavOpen={mobileNavOpen} setMobileNavOpen={setMobileNavOpen}><div className="rounded-2xl border border-[#efc9ba] bg-[#fff0e9] px-6 py-14 text-center" data-testid="status-campaign-detail-error"><CircleAlert className="mx-auto text-[#bd4f26]" size={24} /><h2 className="mt-4 text-xl font-extrabold text-[#8e3a20]">Não conseguimos abrir esta campanha.</h2><p className="mt-2 text-sm text-[#a65d46]">O registro pode ter sido removido ou estar temporariamente indisponível.</p><div className="mt-5 flex justify-center gap-3"><button onClick={() => campaignQuery.refetch()} className="action-button action-button-primary" data-testid="button-campaign-detail-retry"><RefreshCw size={14} /> Tentar novamente</button><Link href="/" className="action-button action-button-secondary" data-testid="link-campaign-detail-back">Voltar</Link></div></div></Shell>;
  }
  return (
    <Shell user={user} title={campaign.nome} eyebrow="Campanhas / Operação" mobileNavOpen={mobileNavOpen} setMobileNavOpen={setMobileNavOpen}>
      <div className="animate-rise-in-delay mx-auto max-w-5xl space-y-5">
         <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div className="flex items-center gap-3"><Link href="/" className="action-button action-button-secondary !px-3" data-testid="link-back-campaign-list"><ArrowLeft size={15} /></Link><div><p className="font-mono text-[9px] uppercase tracking-[.12em] text-[#92939a]">ID {campaign.id}</p><div className="mt-1 flex items-center gap-2"><StatusPill status={campaign.status} /><span className="text-xs text-[#777984]">{statusDescriptions[campaign.status]}</span></div></div></div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <div className="relative">
                <button onClick={() => setConfirmDelete((open) => !open)} className="action-button action-button-danger" data-testid="button-delete-campaign"><Trash2 size={15} /> Excluir campanha</button>
                {confirmDelete && (
                  <ScrollConfirmation className="absolute right-0 top-12 z-10 w-72 max-w-[calc(100vw-2rem)]">
                    <div className="rounded-xl border border-[#efc9ba] bg-[#fffaf6] p-4 text-left shadow-[0_18px_45px_rgba(38,48,68,.14)]" role="alertdialog" aria-labelledby="delete-campaign-title" data-testid="dialog-delete-campaign">
                      <p id="delete-campaign-title" className="text-sm font-extrabold text-[#263044]">Excluir esta campanha?</p>
                      <p className="mt-1 text-xs leading-5 text-[#7d6c6c]">Esta ação remove os metadados da campanha.</p>
                      <div className="mt-4 flex justify-end gap-2">
                        <button onClick={() => setConfirmDelete(false)} className="action-button action-button-secondary !px-3" data-testid="button-cancel-delete">Cancelar</button>
                        <button onClick={deleteCurrent} disabled={deleteCampaign.isPending} className="action-button action-button-danger !px-3" data-testid="button-confirm-delete">{deleteCampaign.isPending ? <LoaderCircle size={14} className="animate-spin" /> : 'Excluir'}</button>
                      </div>
                    </div>
                  </ScrollConfirmation>
                )}
              </div>
           </div>
        </div>
        {deleteCampaign.isError && <div className="rounded-xl border border-[#efc9ba] bg-[#fff0e9] px-4 py-3 text-sm text-[#a64220]" data-testid="status-delete-error">Não foi possível excluir a campanha. Tente novamente.</div>}
          <CampaignJourney
            campaign={campaign}
            recipientSummary={recipientSummaryQuery.data}
            recipientsLoading={recipientSummaryQuery.isLoading}
          />
           <AuditTimeline
             events={auditQuery.data?.events}
             loading={auditQuery.isLoading}
             error={auditQuery.isError}
             onRetry={() => { void auditQuery.refetch(); }}
           />
          {campaign.retomada_em && (
            <p className="rounded-xl border border-[#e5ddd0] bg-[#fbf9f5] px-4 py-3 text-xs text-[#6d7180]" data-testid="text-campaign-resumed-by">
              Retomada em {formatDate(campaign.retomada_em)}
              {campaign.retomado_por_nome || campaign.retomado_por_email ? ` por ${campaign.retomado_por_nome ?? campaign.retomado_por_email}` : ''}
              {campaign.retomada_enviados_base != null ? ` · base de ${formatNumber(campaign.retomada_enviados_base)} envios anteriores` : ''}.
            </p>
          )}
          <CampaignExclusionPanel
            campaignId={campaignId}
            campaignStatus={campaign.status}
            offset={exclusionOffset}
            onOffsetChange={setExclusionOffset}
            query={exclusionQuery}
          />
          <CampaignEmailValidationPanel
            campaignId={campaignId}
            campaignStatus={campaign.status}
          />
          <CampaignForm
            campaign={campaign}
            campaignHasSentMessages={(() => {
              const summary = recipientSummaryQuery.data;
              const hasSent =
                (summary?.metricas_email?.enviados.quantidade ?? 0) > 0 ||
                (summary?.metricas_email_lembrete?.enviados.quantidade ?? 0) > 0;
              if (hasSent) return true;
              return summary?.metricas_email_calculado_em != null &&
                summary.metricas_email_lembrete_calculado_em != null
                ? false
                : null;
            })()}
            recipientsLoading={recipientSummaryQuery.isLoading}
             recipientSection={
               <CampaignRecipientsBlock
                 campaignId={campaignId}
                  campaignStatus={campaign.status}
                 summary={recipientSummaryQuery.data}
                 loading={recipientSummaryQuery.isLoading}
                 onClear={clearCurrentRecipients}
                 confirmClear={confirmClearRecipients}
                 onCancelClear={() => setConfirmClearRecipients(false)}
                 canClear={campaign.status !== 'agendada' && campaign.status !== 'enviando'}
                 clearPending={clearRecipients.isPending}
                 error={recipientSummaryQuery.error ? getErrorMessage(recipientSummaryQuery.error, 'Não foi possível carregar o resumo dos destinatários.') : null}
                 clearError={clearRecipients.error ? getErrorMessage(clearRecipients.error, 'Não foi possível limpar os destinatários.') : null}
               />
             }
            onSaved={(updated) => {
              queryClient.setQueryData(getGetCampaignQueryKey(campaignId), updated);
              queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey() });
              queryClient.invalidateQueries({ queryKey: getGetCampaignAuditQueryKey(campaignId) });
               setOperationError(null);
               setOperationSuccess('Alterações salvas.');
            }}
            onSendTest={sendCampaignTest}
            testPending={sendTest.isPending}
            testError={sendTest.error ? getErrorMessage(sendTest.error, "Não foi possível enviar o teste.") : null}
            testSent={testSent}
            onSchedule={openScheduleDialog}
            schedulePending={scheduleCampaign.isPending}
             onPause={() => changeCampaignStatus('pausada')}
             onResume={requestCampaignResume}
             transitionPending={pauseCampaign.isPending || resumeCampaign.isPending}
             operationError={operationError}
             operationSuccess={operationSuccess}
             onClearOperationMessage={() => { setOperationError(null); setOperationSuccess(null); }}
             scheduleConfirmationPanel={scheduleConfirmationPanel}
             resumeConfirmationPanel={reputationResumePanel}
             sendQuotaPanel={(campaign.status === 'enviando' || campaign.status === 'pausada') ? <SendQuotaPanel campaign={campaign} /> : null}
              onCancel={cancelCurrentCampaign}
              cancelPending={cancelCampaign.isPending}
          />
      </div>
    </Shell>
  );
}