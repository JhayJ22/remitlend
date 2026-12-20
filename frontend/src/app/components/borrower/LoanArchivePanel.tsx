"use client";

import { useState } from "react";
import { Archive, Search } from "lucide-react";
import {
  formatStroopsDisplay,
  useBorrowerLoanArchive,
  type TerminalLoanStatus,
} from "../../hooks/useBorrowerAndLenderFeatures";

interface LoanArchivePanelProps {
  borrowerAddress: string | undefined;
}

const TERMINAL_FILTERS: Array<{ key: TerminalLoanStatus | "all"; label: string }> = [
  { key: "all", label: "All closed" },
  { key: "repaid", label: "Repaid" },
  { key: "defaulted", label: "Defaulted" },
  { key: "liquidated", label: "Liquidated" },
  { key: "cancelled", label: "Cancelled" },
];

export function LoanArchivePanel({ borrowerAddress }: LoanArchivePanelProps) {
  const [statusFilter, setStatusFilter] = useState<TerminalLoanStatus | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);

  const { data, isLoading, isError } = useBorrowerLoanArchive(borrowerAddress, {
    status: statusFilter,
    q: searchQuery,
    cursor,
    limit: 10,
  });

  const items = data?.data.items ?? [];

  return (
    <section
      aria-label="Closed and completed loans archive"
      className="space-y-4 rounded-3xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Archive className="h-5 w-5 text-indigo-600" />
          <div>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Completed &amp; Closed Loan Archive
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Searchable terminal loan records with authoritative status and settlement references.
            </p>
          </div>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-400" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setCursor(null);
            }}
            placeholder="Search loan ID or tx hash"
            aria-label="Search closed loans"
            className="w-full rounded-full border border-zinc-200 bg-zinc-50 py-1.5 pl-9 pr-3 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {TERMINAL_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => {
              setStatusFilter(f.key);
              setCursor(null);
            }}
            className={`rounded-full px-3 py-1 text-xs font-medium transition ${
              statusFilter === f.key
                ? "bg-indigo-600 text-white"
                : "bg-zinc-100 text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {isLoading ? (
        <p className="text-sm text-zinc-500">Loading archived loans...</p>
      ) : isError ? (
        <p className="text-sm text-red-600">Unable to load closed loan archive.</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-zinc-500">No terminal loan records match the current filters.</p>
      ) : (
        <div className="space-y-2">
          {items.map((item) => (
            <article
              key={item.loanId}
              className="flex flex-col gap-2 rounded-2xl border border-zinc-200 p-3 text-sm dark:border-zinc-800 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <p className="font-semibold text-zinc-900 dark:text-zinc-50">
                  Loan #{item.loanId} ·{" "}
                  <span className="uppercase text-indigo-600 dark:text-indigo-400">
                    {item.authoritativeStatus}
                  </span>
                </p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Settlement Ref:{" "}
                  <span className="font-mono">
                    {item.settlementReference.txHash || "Pending"}
                  </span>{" "}
                  (Ledger {item.settlementReference.ledger})
                </p>
              </div>
              <div className="text-right">
                <p className="font-medium text-zinc-900 dark:text-zinc-50">
                  Repaid {formatStroopsDisplay(item.totalRepaidStroops)}
                </p>
                <p className="text-xs text-zinc-500">
                  Principal {formatStroopsDisplay(item.principalStroops)}
                </p>
              </div>
            </article>
          ))}
        </div>
      )}

      {data?.pageInfo.hasNext && data.pageInfo.nextCursor && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setCursor(data.pageInfo.nextCursor)}
            className="rounded-full bg-zinc-900 px-4 py-1.5 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
          >
            Next page
          </button>
        </div>
      )}
    </section>
  );
}
