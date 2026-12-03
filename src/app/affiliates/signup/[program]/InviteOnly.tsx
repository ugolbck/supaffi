import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * What a closed program's signup link shows instead of a form. `expired` is
 * an invite that ran out: whoever opens it has no account to log in to.
 */
export function InviteOnly({ merchantName, programName, expired = false }: { merchantName: string; programName: string; expired?: boolean }) {
  if (expired) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">This invite has expired</CardTitle>
          <CardDescription>Ask {merchantName} for a new one.</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-xl">Invite only</CardTitle>
        <CardDescription>
          {merchantName}, {programName} program
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="outline" className="w-full cursor-pointer" render={<Link href="/affiliates/login" />}>
          Log in
        </Button>
      </CardContent>
    </Card>
  );
}
