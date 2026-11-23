import { useEffect, useState } from "react";
import { AlertTriangle, Clock3 } from "lucide-react";

const STALE_AFTER_MS = 15 * 60_000;
export const COMPLETED_CAMPAIGN_METRICS_WARN_AFTER_MS =
  6 * 60 * 60_000 + STALE_AFTER_MS;

function relativeAge(ageMs: number): string {
  const minutes = Math.floor(Math.max(0, ageMs) / 60_000);
  if (minutes === 0) return "menos de 1 minuto";
  if (minutes < 60) {
    return `${minutes} ${minutes === 1 ? "minuto" : "minutos"}`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} ${hours === 1 ? "hora" : "horas"}`;
  }
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "dia" : "dias"}`;
}

export function MetricFreshness({
  calculadoEm,
  warnAfterMs = STALE_AFTER_MS,
  testId = "status-metric-freshness",
}: {
  calculadoEm?: string | Date | null;
  warnAfterMs?: number;
  testId?: string;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!calculadoEm) {
    return (
      <p
        className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-[#e5ddd0] bg-[#fffdf9] px-2.5 py-1.5 text-[11px] font-medium text-[#6d7180]"
        role="status"
        data-testid={testId}
      >
        <Clock3 size={13} aria-hidden="true" />
        Calculando métricas; aguardando a primeira atualização.
      </p>
    );
  }

  const timestamp = calculadoEm instanceof Date
    ? calculadoEm.getTime()
    : Date.parse(calculadoEm);
  if (!Number.isFinite(timestamp)) {
    return (
      <p
        className="mt-2 inline-flex items-center gap-1.5 rounded-lg border-2 border-[#efc9ba] bg-[#fff0e9] px-2.5 py-1.5 text-[11px] font-bold text-[#a64220]"
        role="alert"
        data-testid={testId}
      >
        <AlertTriangle size={13} aria-hidden="true" />
        Não foi possível confirmar quando as métricas foram atualizadas.
      </p>
    );
  }

  const ageMs = now - timestamp;
  if (ageMs > warnAfterMs) {
    return (
      <p
        className="mt-2 inline-flex items-center gap-1.5 rounded-lg border-2 border-[#e8c56f] bg-[#fff7dc] px-2.5 py-1.5 text-[11px] font-bold leading-5 text-[#74561c]"
        role="alert"
        data-testid={testId}
      >
        <AlertTriangle size={13} aria-hidden="true" />
        Dados desatualizados: última atualização há {relativeAge(ageMs)}. O worker pode ter parado de calcular.
      </p>
    );
  }

  return (
    <p
      className="mt-2 inline-flex items-center gap-1.5 text-[11px] text-[#6d7180]"
      role="status"
      data-testid={testId}
    >
      <Clock3 size={13} aria-hidden="true" />
      Atualizado há {relativeAge(ageMs)}.
    </p>
  );
}

export default MetricFreshness;
