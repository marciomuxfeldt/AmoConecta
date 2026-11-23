// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPLETED_CAMPAIGN_METRICS_WARN_AFTER_MS,
  MetricFreshness,
} from "./MetricFreshness";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("metric freshness status", () => {
  it("says metrics are calculating when no snapshot exists", () => {
    render(<MetricFreshness calculadoEm={null} testId="freshness" />);

    expect(screen.getByTestId("freshness").textContent).toContain(
      "Calculando métricas; aguardando a primeira atualização.",
    );
    expect(screen.getByTestId("freshness").getAttribute("role")).toBe("status");
  });

  it("shows a relative update time for a current snapshot", () => {
    const now = new Date("2026-11-22T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    render(
      <MetricFreshness
        calculadoEm={new Date(now.getTime() - 2 * 60_000)}
        testId="freshness"
      />,
    );

    expect(screen.getByTestId("freshness").textContent).toContain(
      "Atualizado há 2 minutos.",
    );
    expect(screen.getByTestId("freshness").getAttribute("role")).toBe("status");
  });

  it("warns only when the snapshot is older than fifteen minutes", () => {
    const now = new Date("2026-11-22T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const { rerender } = render(
      <MetricFreshness
        calculadoEm={new Date(now.getTime() - 15 * 60_000)}
        testId="freshness"
      />,
    );
    expect(screen.getByTestId("freshness").getAttribute("role")).toBe("status");

    rerender(
      <MetricFreshness
        calculadoEm={new Date(now.getTime() - 15 * 60_000 - 1)}
        testId="freshness"
      />,
    );
    expect(screen.getByTestId("freshness").textContent).toContain(
      "Dados desatualizados",
    );
    expect(screen.getByTestId("freshness").textContent).toContain(
      "O worker pode ter parado de calcular.",
    );
    expect(screen.getByTestId("freshness").getAttribute("role")).toBe("alert");
  });

  it("shows completed campaign ages in hours without a false stale warning", () => {
    const now = new Date("2026-11-22T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { rerender } = render(
      <MetricFreshness
        calculadoEm={new Date(now.getTime() - 6 * 60 * 60_000)}
        warnAfterMs={COMPLETED_CAMPAIGN_METRICS_WARN_AFTER_MS}
        testId="freshness"
      />,
    );

    expect(screen.getByTestId("freshness").textContent).toContain(
      "Atualizado há 6 horas.",
    );
    expect(screen.getByTestId("freshness").getAttribute("role")).toBe("status");

    rerender(
      <MetricFreshness
        calculadoEm={new Date(
          now.getTime() - COMPLETED_CAMPAIGN_METRICS_WARN_AFTER_MS - 1,
        )}
        warnAfterMs={COMPLETED_CAMPAIGN_METRICS_WARN_AFTER_MS}
        testId="freshness"
      />,
    );
    expect(screen.getByTestId("freshness").textContent).toContain(
      "Dados desatualizados",
    );
    expect(screen.getByTestId("freshness").getAttribute("role")).toBe("alert");
  });
});
