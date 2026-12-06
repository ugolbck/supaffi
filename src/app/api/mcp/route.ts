import { ext } from "@/extensions";
import { handleMcpRequest } from "@/lib/mcp/endpoint";

// The MCP endpoint for AI assistants. Authenticated by the key in the request,
// not by a session, so requireOwner does not apply: owners.canUse is asked
// here instead, for the key's Owner, before any of their data is read.

const canUse = (ownerId: string) => ext.owners.canUse(ownerId);

export async function POST(request: Request) {
  return handleMcpRequest(request, canUse);
}

export async function GET(request: Request) {
  return handleMcpRequest(request, canUse);
}

export async function DELETE(request: Request) {
  return handleMcpRequest(request, canUse);
}
