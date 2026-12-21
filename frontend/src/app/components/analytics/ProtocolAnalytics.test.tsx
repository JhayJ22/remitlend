import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ProtocolAnalytics, protocolStatsToCsv } from "./ProtocolAnalytics";

const stats = {
  from: "2026-01-01T00:00:00.000Z",
  to: "2026-02-01T00:00:00.000Z",
  bucket: "day" as const,
  loansByStatus: { active: 3, defaulted: 1 },
  volumeByBucket: [{ timestamp: "2026-01-01T00:00:00.000Z", totalOriginated: "100.5", totalRepaid: "10" }],
  defaultRateByCorridor: { "USD-NGN": 0.25 },
  scoreDistribution: [{ bucket: "300-499", count: 2 }],
};

const mockHook = jest.fn();
jest.mock("../../hooks/useApi", () => ({ useProtocolStats: (d: number) => mockHook(d) }));
jest.mock("recharts", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return new Proxy({}, { get: () => Pass });
});

const mockSignedExport = jest.fn();
jest.mock("../../utils/analyticsExport", () => ({
  downloadSignedAnalyticsExport: (...args: unknown[]) => mockSignedExport(...args),
}));

const manifest = {
  manifestId: "a".repeat(64),
  schema: "analytics-export-manifest/v1",
  report: { sha256: "b".repeat(64), rowCount: 4 },
  lineage: { sourceCheckpoints: [], moneyUnits: { scale: 7 }, redactionPolicy: {} },
};

describe("ProtocolAnalytics", () => {
  beforeEach(() => {
    mockHook.mockReset();
    mockSignedExport.mockReset();
  });

  it("renders four labelled charts", () => {
    mockHook.mockReturnValue({ data: stats, isLoading: false, isError: false });
    render(<ProtocolAnalytics />);
    expect(screen.getAllByRole("img")).toHaveLength(4);
    expect(screen.getByLabelText(/histogram of borrower credit scores/i)).toBeTruthy();
  });

  it("date range filter refetches with the chosen window", () => {
    mockHook.mockReturnValue({ data: stats, isLoading: false, isError: false });
    render(<ProtocolAnalytics />);
    fireEvent.click(screen.getByText("Last 90 days"));
    expect(mockHook).toHaveBeenLastCalledWith(90);
    fireEvent.click(screen.getByText("Last 365 days"));
    expect(mockHook).toHaveBeenLastCalledWith(365);
  });

  it("shows loading and error states", () => {
    mockHook.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    const { rerender } = render(<ProtocolAnalytics />);
    expect(screen.getByRole("status")).toBeTruthy();
    mockHook.mockReturnValue({ data: undefined, isLoading: false, isError: true, refetch: jest.fn() });
    rerender(<ProtocolAnalytics />);
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("CSV has correct headers and data", () => {
    const lines = protocolStatsToCsv(stats).split("\n");
    expect(lines[0]).toBe('"section","label","value","value2"');
    expect(lines).toContain('"loansByStatus","active","3",""');
    expect(lines).toContain('"volumeByBucket","2026-01-01T00:00:00.000Z","100.5","10"');
    expect(lines).toContain('"defaultRateByCorridor","USD-NGN","0.25",""');
    expect(lines).toContain('"scoreDistribution","300-499","2",""');
  });

  it("exports a signed, lineage-aware report for the selected window", async () => {
    mockHook.mockReturnValue({ data: stats, isLoading: false, isError: false });
    mockSignedExport.mockResolvedValue(manifest);
    render(<ProtocolAnalytics />);

    fireEvent.click(screen.getByRole("button", { name: /export signed csv/i }));

    await waitFor(() => expect(mockSignedExport).toHaveBeenCalledTimes(1));
    const call = mockSignedExport.mock.calls[0][0];
    expect(call.reportType).toBe("protocol_stats");
    expect(call.format).toBe("csv");
    expect(call.filters.bucket).toBe("day");
    expect(new Date(call.filters.from).toISOString()).toBe(call.filters.from);
    expect(new Date(call.filters.to).toISOString()).toBe(call.filters.to);
    expect(new Date(call.filters.from).getTime()).toBeLessThan(new Date(call.filters.to).getTime());

    await waitFor(() =>
      expect(screen.getByTestId("analytics-export-status").textContent).toContain(
        manifest.manifestId.slice(0, 12),
      ),
    );
    expect(
      screen.getByTestId("analytics-export-verification-notice"),
    ).toBeTruthy();
  });

  it("surfaces export failures without claiming a verified download", async () => {
    mockHook.mockReturnValue({ data: stats, isLoading: false, isError: false });
    mockSignedExport.mockRejectedValue(new Error("Analytics export failed (503)."));
    render(<ProtocolAnalytics />);

    fireEvent.click(screen.getByRole("button", { name: /export signed csv/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("503"));
    expect(screen.queryByTestId("analytics-export-status")).toBeNull();
  });
});
