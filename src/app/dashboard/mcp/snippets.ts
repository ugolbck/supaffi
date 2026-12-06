// The setup each assistant takes, with the key filled in.

export function claudeCodeCommand(url: string, key: string): string {
  return `claude mcp add --transport http supaffi ${url} --header "Authorization: Bearer ${key}"`;
}

export function cursorConfig(url: string, key: string): string {
  return JSON.stringify({ mcpServers: { supaffi: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
}
