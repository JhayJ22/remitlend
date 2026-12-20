import { render, screen } from "@testing-library/react";
import {
  AnalyticsExportVerificationNotice,
  ANALYTICS_EXPORT_VERIFICATION_ASSUMPTIONS,
} from "../AnalyticsExportVerificationNotice";

describe("AnalyticsExportVerificationNotice", () => {
  it("explains the signed manifest, money units, and redaction assumptions", () => {
    render(<AnalyticsExportVerificationNotice />);

    expect(screen.getByTestId("analytics-export-verification-notice")).toBeTruthy();
    expect(screen.getByTestId("analytics-export-verification-summary").textContent).toContain(
      "signed manifest.json",
    );
    expect(screen.getByTestId("analytics-export-verification-summary").textContent).toContain(
      "money units",
    );
    expect(
      screen.getByTestId("analytics-export-verification-assumptions").children,
    ).toHaveLength(ANALYTICS_EXPORT_VERIFICATION_ASSUMPTIONS.length);
    expect(screen.getByText(/Stellar ledger remains the ultimate authority/)).toBeTruthy();
    expect(screen.getByText(/exact integer stroop strings/)).toBeTruthy();
  });
});
