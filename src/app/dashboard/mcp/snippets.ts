// The setup each assistant takes, with the key filled in when there is one.

export const KEY_PLACEHOLDER = "YOUR_SUPAFFI_KEY";

export function claudeCodeCommand(url: string, key: string = KEY_PLACEHOLDER): string {
  return `claude mcp add --transport http supaffi ${url} --header "Authorization: Bearer ${key}"`;
}

export function cursorConfig(url: string, key: string = KEY_PLACEHOLDER): string {
  return JSON.stringify({ mcpServers: { supaffi: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
}
