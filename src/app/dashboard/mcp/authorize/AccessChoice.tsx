"use client";

import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const ACCESS = { read: "Read only", write: "Read and change" };

export function AccessChoice({ defaultValue }: { defaultValue: "read" | "write" }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="access">Access</Label>
      <Select name="access" items={ACCESS} defaultValue={defaultValue}>
        <SelectTrigger id="access" className="h-9 w-56 cursor-pointer">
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
  );
}
