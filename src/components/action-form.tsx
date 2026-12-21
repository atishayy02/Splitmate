"use client";

import { useActionState, type ReactNode } from "react";
import type { ActionState } from "@/app/actions";

type FeedbackAction = (previous: ActionState, formData: FormData) => Promise<ActionState>;

export function ActionForm({ action, className, children }: {
  action: FeedbackAction;
  className?: string;
  children: ReactNode;
}) {
  const [state, formAction, pending] = useActionState(action, { error: null });
  return <form action={formAction} className={className} aria-busy={pending}>
    {state.error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{state.error}</p>}
    {children}
  </form>;
}
