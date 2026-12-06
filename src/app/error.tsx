"use client";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { CenteredShell } from "@/components/CenteredShell";

export default function Error({ retry }: { error: unknown; retry: () => void }) {
  return (
    <CenteredShell>
      <Card>
        <CardHeader>
          <CardDescription>Something went wrong. Reload the page.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button className="w-full cursor-pointer" onClick={() => retry()}>
            Reload
          </Button>
        </CardContent>
      </Card>
    </CenteredShell>
  );
}
