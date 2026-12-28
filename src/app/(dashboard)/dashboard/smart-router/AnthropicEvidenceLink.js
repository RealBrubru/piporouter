"use client";

import Link from "next/link";
import { translate as t } from "@/i18n/runtime";

export default function AnthropicEvidenceLink() {
  return <Link className="mb-3 inline-block text-sm text-primary underline" href="/dashboard/smart-router#anthropic-resources">
    {t("Anthropic and Claude resource evidence")}
  </Link>;
}
