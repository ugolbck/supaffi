"use client";

import Link from "next/link";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MIN_PASSWORD_LENGTH } from "@/lib/passwordPolicy";

// The refusal setAffiliatePassword gives an expired or used link.
const INVALID_LINK = "This link has expired or was already used.";

type Action = (prevState: { error: string }, formData: FormData) => Promise<{ error: string }>;

export function SetPasswordForm({
  action,
  canReset,
  email,
  merchantName,
}: {
  action: Action;
  canReset: boolean;
  /** Null when the link is no longer valid. */
  email: string | null;
  merchantName: string;
}) {
  const [state, formAction, pending] = useActionState(action, { error: "" });

  if (!email) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>This link has expired or was already used</CardTitle>
          {!canReset && <CardDescription>Ask {merchantName} for a new one.</CardDescription>}
        </CardHeader>
        {canReset && (
          <CardContent>
            <Button className="w-full cursor-pointer" render={<Link href="/affiliates/forgot-password" />}>
              Get a new link
            </Button>
          </CardContent>
        )}
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Set your password</CardTitle>
        <CardDescription>{email}</CardDescription>
      </CardHeader>
      <CardContent>
        <form action={formAction} className="flex flex-col gap-4">
          {state.error && (
            <p role="alert" className="text-[13px] text-status-danger">
              {state.error}
              {state.error === INVALID_LINK &&
                (canReset ? (
                  <>
                    {" "}
                    <Link href="/affiliates/forgot-password" className="cursor-pointer font-medium underline underline-offset-2">
                      Get a new link
                    </Link>
                  </>
                ) : (
                  ` Ask ${merchantName} for a new one.`
                ))}
            </p>
          )}
          {/* Tells a password manager which account the new password is for. */}
          <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="password">New password</Label>
            <Input
              id="password"
              type="password"
              name="password"
              autoComplete="new-password"
              minLength={MIN_PASSWORD_LENGTH}
              placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
              required
            />
          </div>
          <Button type="submit" className="cursor-pointer" disabled={pending}>
            Save and log in
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
