"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { AlertTriangle } from "lucide-react";
import { useUserStore } from "../../stores/useUserStore";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export function DeadLetterBadge() {
  const t = useTranslations("AdminLayout");
  const token = useUserStore((state) => state.authToken);
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    fetch(`${API_URL}/api/admin/webhooks/dead-letter?limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { data?: { pagination?: { total?: number } } } | null) => {
        if (!cancelled) {
          setCount(data?.data?.pagination?.total ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) setCount(null);
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  return (
    <Link
      className="inline-flex items-center gap-1.5 underline underline-offset-4"
      href="/admin/webhooks/dead-letter"
    >
      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
      <span>{t("webhookDeadLetter")}</span>
      {count !== null && count > 0 ? (
        <span
          className="inline-flex min-w-5 items-center justify-center rounded-full bg-amber-600 px-1.5 text-xs font-semibold text-white"
          data-testid="webhook-dead-letter-badge"
        >
          {count}
        </span>
      ) : null}
    </Link>
  );
}
