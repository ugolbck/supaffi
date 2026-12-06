import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export function SetupClosed() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-xl">Setup is closed</CardTitle>
        <CardDescription>
          Restart the server, then copy the new setup token from its logs.
        </CardDescription>
      </CardHeader>
    </Card>
  );
}
