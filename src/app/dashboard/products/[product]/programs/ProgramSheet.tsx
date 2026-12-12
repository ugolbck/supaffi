"use client";

import { useRouter } from "next/navigation";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { TermsForm, type DiscountField } from "@/components/TermsForm";
import type { ProgramFormValues } from "@/lib/programValidation";

/**
 * The terms form, in the panel the list opens. Same form onboarding uses, so a
 * program is written and read in one place and the explanations underneath the
 * fields do not exist twice.
 */

type Action = (prev: { error: string }, formData: FormData) => Promise<{ error: string }>;

export function ProgramSheet({
  title,
  action,
  initial,
  signupOpen,
  approveAffiliates,
  discount,
  listHref,
}: {
  title: string;
  action: Action;
  initial?: ProgramFormValues;
  signupOpen: boolean;
  approveAffiliates?: boolean;
  discount?: DiscountField;
  listHref: string;
}) {
  const router = useRouter();

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) router.push(listHref);
      }}
    >
      <SheetContent className="w-[420px] overflow-y-auto data-[side=right]:sm:max-w-[420px]">
        <SheetHeader className="pr-12">
          <SheetTitle className="truncate">{title}</SheetTitle>
        </SheetHeader>
        <div className="px-4 pb-6">
          <TermsForm action={action} initial={initial} signupOpen={signupOpen} approveAffiliates={approveAffiliates} askMinimum discount={discount} submitLabel={initial ? "Save" : "Create program"} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
