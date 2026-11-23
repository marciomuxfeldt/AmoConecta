// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReputation = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@workspace/api-client-react", () => ({
  getGetEngagementReputationQueryKey: () => ["engagement", "reputation"],
  useGetEngagementReputation: () => ({
    data: mockReputation.current,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));

import { AccountReputationCard } from "./AccountReputationCard";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("account reputation card cache state", () => {
  it("shows a calculation state instead of zero metrics when no cache exists", () => {
    mockReputation.current = {
      calculado_em: null,
      periodo_inicio: null,
      periodo_fim: null,
      total_enviado: null,
      total_entregue: null,
      bounce: null,
      reclamacao: null,
    };

    render(<AccountReputationCard />);

    expect(screen.getByTestId("status-account-reputation-calculating")).toBeTruthy();
    expect(screen.getByTestId("status-account-reputation-freshness").textContent).toContain(
      "Calculando métricas",
    );
    expect(screen.queryByTestId("account-reputation-metrics")).toBeNull();
  });

  it("shows the prominent worker warning when cached metrics are older than fifteen minutes", () => {
    const now = new Date("2026-11-22T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mockReputation.current = {
      calculado_em: new Date(now.getTime() - 16 * 60_000).toISOString(),
      periodo_inicio: "2026-11-08T12:00:00.000Z",
      periodo_fim: "2026-11-22T12:00:00.000Z",
      total_enviado: 100,
      total_entregue: 95,
      bounce: {
        quantidade: 2,
        percentual: 2,
        limite_revisao_percentual: 5,
        limite_pausa_percentual: 10,
      },
      reclamacao: {
        quantidade: 0,
        percentual: 0,
        limite_revisao_percentual: 0.1,
        limite_pausa_percentual: 0.5,
      },
    };

    render(<AccountReputationCard />);

    expect(screen.getByTestId("status-account-reputation-freshness").textContent).toContain(
      "Dados desatualizados",
    );
    expect(screen.getByTestId("status-account-reputation-freshness").textContent).toContain(
      "O worker pode ter parado de calcular.",
    );
    expect(screen.getByTestId("account-reputation-metrics")).toBeTruthy();
  });
});
