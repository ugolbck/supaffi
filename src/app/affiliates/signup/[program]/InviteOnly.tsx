import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * What a closed program's signup link shows instead of a form. `expired` is
 * an invite that ran out or was already used. `openProgramSlug` is another
 * program of the product anyone can join, when there is one.
 */
export function InviteOnly({
  merchantName,
  expired = false,
  openProgramSlug = null,
}: {
  merchantName: string;
  expired?: boolean;
  openProgramSlug?: string | null;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-xl">{expired ? "This invite no longer works" : "Invite only"}</CardTitle>
        <CardDescription>{expired ? `Ask ${merchantName} for a new one.` : `Ask ${merchantName} for an invite.`}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {openProgramSlug && (
          <Button className="w-full cursor-pointer" render={<Link href={`/affiliates/signup/${openProgramSlug}`} />}>
            Join the open program
          </Button>
        )}
        <Button variant="outline" className="w-full cursor-pointer" render={<Link href="/affiliates/login" />}>
          Log in
        </Button>
      </CardContent>
    </Card>
  );
}
