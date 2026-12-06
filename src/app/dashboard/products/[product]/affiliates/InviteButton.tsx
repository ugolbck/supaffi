"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { CopyField } from "@/components/onboarding/CodeBlock";
import { inviteAction } from "./affiliateActions";

type Sent = { email: string; url: string; emailed: boolean };

/** Invites someone to a program, open or closed, by email. */
export function InviteButton({
  product,
  programs,
  defaultProgramId = null,
  defaultOpen = false,
  size,
}: {
  product: { id: string; slug: string };
  programs: { id: string; name: string }[];
  /** The program the list is filtered to, picked first. */
  defaultProgramId?: string | null;
  /** Opened on arrival, from a program card's Invite button. */
  defaultOpen?: boolean;
  size?: "sm";
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [email, setEmail] = useState("");
  const [programId, setProgramId] = useState(defaultProgramId ?? programs[0]?.id ?? "");
  const [error, setError] = useState("");
  const [sent, setSent] = useState<Sent | null>(null);
  const [pending, start] = useTransition();
  const names = Object.fromEntries(programs.map((p) => [p.id, p.name]));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          // Closing drops ?invite from the address, so a reload does not reopen it.
          const url = new URL(window.location.href);
          if (url.searchParams.has("invite")) {
            url.searchParams.delete("invite");
            window.history.replaceState(null, "", url);
          }
          setEmail("");
          setError("");
          setSent(null);
        }
      }}
    >
      <DialogTrigger render={<Button variant="secondary" size={size} className="cursor-pointer" />}>Invite</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        {sent ? (
          <>
            <DialogHeader>
              <DialogTitle>{sent.emailed ? "Invite sent" : `Send this link to ${sent.email}`}</DialogTitle>
              <DialogDescription>
                {sent.emailed ? `${sent.email} shows up in Affiliates after signing up. The link works for 14 days.` : "Works for 14 days."}
              </DialogDescription>
            </DialogHeader>
            {!sent.emailed && (
              <div className="min-w-0">
                <CopyField value={sent.url} mono={false} />
              </div>
            )}
            <DialogFooter>
              <Button className="cursor-pointer" onClick={() => setOpen(false)}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              start(async () => {
                const result = await inviteAction(product, { email, programId });
                if ("error" in result) setError(result.error);
                else setSent(result);
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>Invite an affiliate</DialogTitle>
            </DialogHeader>
            {error && (
              <p role="alert" className="text-sm text-status-danger">
                {error}
              </p>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="invite-email">Email</Label>
              <Input id="invite-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="invite-program">Program</Label>
              <Select items={names} value={programId} onValueChange={(v) => setProgramId(String(v))}>
                <SelectTrigger id="invite-program" className="h-9 w-full cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {programs.map((p) => (
                    <SelectItem key={p.id} value={p.id} className="cursor-pointer">
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button type="submit" className="cursor-pointer" disabled={pending || !email.trim()}>
                Send invite
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
