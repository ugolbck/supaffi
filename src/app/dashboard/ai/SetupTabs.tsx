"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CodeBlock } from "@/components/onboarding/CodeBlock";
import { claudeCodeCommand, cursorConfig } from "./snippets";

function Steps({ steps }: { steps: string[] }) {
  return (
    <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm">
      {steps.map((step) => (
        <li key={step}>{step}</li>
      ))}
    </ol>
  );
}

/** One tab per assistant. Claude and ChatGPT sign in; Claude Code and Cursor take a key. */
export function SetupTabs({ url }: { url: string }) {
  return (
    <Tabs defaultValue="claude" className="gap-4">
      <TabsList>
        <TabsTrigger value="claude">Claude</TabsTrigger>
        <TabsTrigger value="chatgpt">ChatGPT</TabsTrigger>
        <TabsTrigger value="cursor">Cursor</TabsTrigger>
        <TabsTrigger value="claude-code">Claude Code</TabsTrigger>
      </TabsList>

      <TabsContent value="claude" className="flex flex-col gap-3">
        <Steps
          steps={[
            "In Claude, open Settings, then Connectors, then Add custom connector.",
            `Name it Supaffi and paste ${url} as the URL.`,
            "Click Connect, log in to Supaffi if asked, and allow access.",
          ]}
        />
        <p className="text-sm text-muted-foreground">Claude connects from the internet, so this Supaffi must be reachable over HTTPS.</p>
      </TabsContent>

      <TabsContent value="chatgpt" className="flex flex-col gap-3">
        <Steps
          steps={[
            "In ChatGPT, open Settings, then Apps and Connectors, then Advanced settings, and turn on Developer mode.",
            "Back in Apps and Connectors, click Create.",
            `Name it Supaffi, paste ${url} as the URL and choose OAuth.`,
            "Click Create, log in to Supaffi if asked, and allow access.",
          ]}
        />
        <p className="text-sm text-muted-foreground">ChatGPT connects from the internet, so this Supaffi must be reachable over HTTPS.</p>
      </TabsContent>

      <TabsContent value="cursor" className="flex flex-col gap-3">
        <Steps steps={["Create a key below.", "Add this to .cursor/mcp.json in your project, or to ~/.cursor/mcp.json, with your key."]} />
        <CodeBlock title="mcp.json" code={cursorConfig(url)} />
      </TabsContent>

      <TabsContent value="claude-code" className="flex flex-col gap-3">
        <Steps steps={["Create a key below.", "Run this in your terminal with your key."]} />
        <CodeBlock title="Terminal" code={claudeCodeCommand(url)} />
      </TabsContent>
    </Tabs>
  );
}
