import { createExpenseFormAction, editExpenseFormAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";

export type ExpenseMember = { id: string; name: string };
export type ExpenseDraft = {
  id: string;
  groupId: string;
  description: string;
  amount: number;
  category: string;
  method: string;
  payers: { userId: string; amount: number }[];
  shares: { userId: string; amount: number; value: string | null }[];
};

export function ExpenseForm({ groupId, members, currentUserId, expense, requestKey }: {
  groupId: string;
  members: ExpenseMember[];
  currentUserId: string;
  expense?: ExpenseDraft;
  requestKey?: string;
}) {
  const formAction = expense ? editExpenseFormAction : createExpenseFormAction;
  const selectedPayers = new Set(expense?.payers.map((payer) => payer.userId) ?? [currentUserId]);
  const selectedParticipants = new Set(expense?.shares.map((share) => share.userId) ?? members.map((member) => member.id));
  const payerAmounts = new Map(expense?.payers.map((payer) => [payer.userId, payer.amount]));
  const shares = new Map(expense?.shares.map((share) => [share.userId, share.value]));
  const method = expense?.method ?? "equal";

  return <ActionForm action={formAction} className="mt-7 space-y-6 rounded-2xl border bg-white p-6">
    <input type="hidden" name="groupId" value={groupId} />
    {expense ? <input type="hidden" name="expenseId" value={expense.id} /> : <input type="hidden" name="requestKey" value={requestKey} />}
    <label className="block text-sm font-medium">Description<input name="description" required minLength={2} maxLength={120} defaultValue={expense?.description} placeholder="e.g. Dinner" className="mt-2 w-full rounded-xl border p-3" /></label>
    <div className="grid gap-4 sm:grid-cols-2">
      <label className="block text-sm font-medium">Total amount (INR)<input name="amount" type="number" min="0.01" step="0.01" required defaultValue={expense ? (expense.amount / 100).toFixed(2) : undefined} placeholder="0.00" className="mt-2 w-full rounded-xl border p-3" /></label>
      <label className="block text-sm font-medium">Category<select name="category" defaultValue={expense?.category ?? "Other"} className="mt-2 w-full rounded-xl border bg-white p-3">{["Food", "Transport", "Home", "Utilities", "Entertainment", "Travel", "Other"].map((item) => <option key={item}>{item}</option>)}</select></label>
    </div>

    <fieldset className="rounded-xl border p-4">
      <legend className="px-1 text-sm font-semibold">Who paid?</legend>
      <p className="mb-3 text-xs text-slate-500">Select one or more payers. Contributions must add up to the total.</p>
      <div className="space-y-2">{members.map((member) => <label key={member.id} className="grid grid-cols-[1fr_minmax(7rem,10rem)] items-center gap-3 rounded-lg bg-slate-50 p-3 text-sm">
        <span className="flex items-center gap-2"><input type="checkbox" name="payerIds" value={member.id} defaultChecked={selectedPayers.has(member.id)} />{member.name}{member.id === currentUserId ? " (you)" : ""}</span>
        <input name={`payerAmount_${member.id}`} type="number" min="0.01" step="0.01" defaultValue={payerAmounts.has(member.id) ? (payerAmounts.get(member.id)! / 100).toFixed(2) : undefined} placeholder="Amount paid" aria-label={`${member.name} amount paid`} className="w-full rounded-lg border bg-white p-2" />
      </label>)}</div>
    </fieldset>

    <fieldset className="rounded-xl border p-4">
      <legend className="px-1 text-sm font-semibold">How should it be split?</legend>
      <label className="block text-sm">Split method<select name="splitMethod" defaultValue={method} className="mt-2 w-full rounded-xl border bg-white p-3"><option value="equal">Equally</option><option value="exact">Exact amounts</option><option value="percentage">Percentages</option><option value="weighted">By weights</option></select></label>
      <p className="mb-3 mt-3 text-xs text-slate-500">Choose the participants below. For custom splits, fill in a value for each selected person.</p>
      <div className="space-y-2">{members.map((member) => <label key={member.id} className="grid grid-cols-[1fr_minmax(7rem,10rem)] items-center gap-3 rounded-lg bg-slate-50 p-3 text-sm">
        <span className="flex items-center gap-2"><input type="checkbox" name="participantIds" value={member.id} defaultChecked={selectedParticipants.has(member.id)} />{member.name}{member.id === currentUserId ? " (you)" : ""}</span>
        <input name={`shareValue_${member.id}`} type="number" min="0" step="0.01" defaultValue={shares.get(member.id) ?? undefined} placeholder="Custom value" aria-label={`${member.name} split value`} className="w-full rounded-lg border bg-white p-2" />
      </label>)}</div>
      <p className="mt-3 text-xs text-slate-500">Exact amounts are entered in INR. Percentages must total 100. Weights are relative values.</p>
    </fieldset>
    <button className="w-full rounded-xl bg-emerald-700 p-3 font-semibold text-white">{expense ? "Save changes" : "Save expense"}</button>
  </ActionForm>;
}
