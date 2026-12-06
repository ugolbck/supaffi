"use client";

import { startTransition, useActionState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const PROVIDERS: Record<string, string> = { STRIPE: "Stripe", POLAR: "Polar" };

/**
 * The payment provider, changeable until a key or token is saved. After that
 * every payment reference belongs to the provider, so it is shown, not edited.
 */
export function ProviderField({
  value,
  locked,
  action,
}: {
  value: string;
  locked: boolean;
  action: (prev: { error: string }, formData: FormData) => Promise<{ error: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, { error: "" });

  if (locked) {
    return (
      <div className="flex h-14 items-center pl-4">
        <span className="text-[15px]">{PROVIDERS[value] ?? value}</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 px-4 py-2.5">
      <Select
        items={PROVIDERS}
        value={value}
        disabled={pending}
        onValueChange={(next) => {
          const data = new FormData();
          data.set("paymentProvider", String(next));
          startTransition(() => formAction(data));
        }}
      >
        <SelectTrigger aria-label="Payments" className="h-9 w-40 cursor-pointer">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(PROVIDERS).map(([id, text]) => (
            <SelectItem key={id} value={id} className="cursor-pointer">
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {state.error && (
        <p role="alert" className="text-[13px] text-status-danger">
          {state.error}
        </p>
      )}
    </div>
  );
}
