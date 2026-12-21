"use client";

import { useState } from "react";
import { deleteExpenseFormAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";

export function DeleteExpenseButton({ expenseId }: { expenseId: string }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) return <button type="button" onClick={() => setConfirming(true)} className="rounded-xl border border-rose-200 px-4 py-2 text-sm font-semibold text-rose-700">Delete expense</button>;
  return <ActionForm action={deleteExpenseFormAction} className="flex flex-wrap items-center gap-2">
    <input type="hidden" name="expenseId" value={expenseId} />
    <span className="text-sm text-rose-700">Delete this expense and recalculate balances?</span>
    <button className="rounded-lg bg-rose-700 px-3 py-2 text-sm font-semibold text-white">Confirm delete</button>
    <button type="button" onClick={() => setConfirming(false)} className="rounded-lg border px-3 py-2 text-sm">Cancel</button>
  </ActionForm>;
}
