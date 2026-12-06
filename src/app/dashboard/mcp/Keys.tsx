"use client";

import { useState, useTransition } from "react";
import { KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { CodeBlock, CopyField } from "@/components/onboarding/CodeBlock";
import { Term } from "@/components/Term";
import { formatDate } from "@/lib/format";
import { createKeyAction, revokeKeyAction } from "./keyActions";
import { claudeCodeCommand, cursorConfig } from "./snippets";

const ACCESS = { read: "Read", write: "Read & write" };

export const WRITE_TIP = "Read & write also lets it change programs, affiliates and promo codes.";

type KeyView = {
  id: string;
  name: string;
  prefix: string;
  canWrite: boolean;
  signedIn: boolean;
  lastUsedAt: string | null;
  createdAt: string;
};

/** Makes a key, then shows it once with the setup it goes into. */
export function NewKeyButton({ url }: { url: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [access, setAccess] = useState<keyof typeof ACCESS>("read");
  const [error, setError] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function reset() {
    setName("");
    setAccess("read");
    setError("");
    setKey(null);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger render={<Button size="sm" className="cursor-pointer" />}>New key</DialogTrigger>
      {/* One column that can shrink: the config scrolls inside its card
          instead of widening the dialog. */}
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-xl">
        {key ? (
          <>
            <DialogHeader>
              <DialogTitle>Copy your key</DialogTitle>
            </DialogHeader>
            <div className="flex min-w-0 flex-col gap-4">
              <p className="text-sm text-muted-foreground">It is shown once. Store it somewhere safe.</p>
              <CopyField value={key} />
              <CodeBlock title="Claude Code" code={claudeCodeCommand(url, key)} />
              <CodeBlock title="Cursor mcp.json" code={cursorConfig(url, key)} />
            </div>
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
                const result = await createKeyAction({ name, canWrite: access === "write" });
                if ("error" in result) setError(result.error);
                else setKey(result.key);
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>New key</DialogTitle>
            </DialogHeader>
            {error && (
              <p role="alert" className="text-sm text-status-danger">
                {error}
              </p>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="key-name">Name</Label>
              <Input id="key-name" value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="key-access">
                <Term tip={WRITE_TIP}>Access</Term>
              </Label>
              <Select items={ACCESS} value={access} onValueChange={(v) => setAccess(v === "write" ? "write" : "read")}>
                <SelectTrigger id="key-access" className="h-9 w-full cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(ACCESS).map(([value, label]) => (
                    <SelectItem key={value} value={value} className="cursor-pointer">
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button type="submit" className="cursor-pointer" disabled={pending || !name.trim()}>
                Create key
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RevokeButton({ id, name }: { id: string; name: string }) {
  const [pending, start] = useTransition();
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" className="cursor-pointer" />}>Revoke</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Revoke {name}?</AlertDialogTitle>
          <AlertDialogDescription>Anything using this key loses access right away.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="cursor-pointer">Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            className="cursor-pointer"
            disabled={pending}
            onClick={() => start(() => revokeKeyAction(id))}
          >
            {pending ? "Revoking..." : "Revoke key"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function KeysTable({ keys }: { keys: KeyView[] }) {
  if (keys.length === 0) {
    return <EmptyState icon={<KeyRound />} title="No connections yet" />;
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-5">Name</TableHead>
          <TableHead>Key</TableHead>
          <TableHead>Access</TableHead>
          <TableHead>Last used</TableHead>
          <TableHead>Created</TableHead>
          <TableHead className="pr-5" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {keys.map((k) => (
          <TableRow key={k.id}>
            <TableCell className="pl-5 font-medium">{k.name}</TableCell>
            <TableCell className={k.signedIn ? "text-muted-foreground" : "font-mono text-muted-foreground"}>
              {k.signedIn ? "Signed in" : `${k.prefix}…`}
            </TableCell>
            <TableCell>{k.canWrite ? ACCESS.write : ACCESS.read}</TableCell>
            <TableCell className="text-muted-foreground">{k.lastUsedAt ? formatDate(new Date(k.lastUsedAt)) : "Never"}</TableCell>
            <TableCell className="text-muted-foreground">{formatDate(new Date(k.createdAt))}</TableCell>
            <TableCell className="pr-5 text-right">
              <RevokeButton id={k.id} name={k.name} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
