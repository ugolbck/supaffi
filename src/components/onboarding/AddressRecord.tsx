import { dnsRecordName } from "@/lib/onboarding";
import { RecordTable } from "./RecordTable";

/**
 * The A record that points the product's subdomain at this server, for the
 * subdomain step and the product settings. Without SUPAFFI_HOST_IP the value
 * is named rather than shown, since the server cannot know its own address.
 */
export function AddressRecordTable({ domain }: { domain: string }) {
  const hostIp = process.env.SUPAFFI_HOST_IP?.trim() || null;
  return (
    <RecordTable
      records={[
        { label: "Type", value: "A", badge: true, copyable: false },
        { label: "Name", value: dnsRecordName(domain) },
        { label: "Value", value: hostIp, missing: "Your server's IP address" },
        { label: "Proxy", value: "Off", copyable: false },
      ]}
    />
  );
}
