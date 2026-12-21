"use client";

import { useState } from "react";
import { reverseSettlementFormAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";

export function SettlementReversalForm({ settlementId }: { settlementId: string }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) return <button type="button" onClick={() => setConfirming(true)} className="mt-2 text-xs font-medium text-rose-700">Correct / reverse</button>;
  return <ActionForm action={reverseSettlementFormAction} className="mt-2 space-y-2">
    <input type="hidden" name="settlementId" value={settlementId} />
    <input name="note" maxLength={500} placeholder="Correction reason (optional)" className="w-full rounded-lg border p-2 text-xs" />
    <div className="flex gap-2"><button className="rounded-lg bg-rose-700 px-3 py-2 text-xs font-semibold text-white">Confirm reversal</button><button type="button" onClick={() => setConfirming(false)} className="rounded-lg border px-3 py-2 text-xs">Cancel</button></div>
  </ActionForm>;
}
