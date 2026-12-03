import type { Instrumentation } from "next";
import { installedErrors } from "@/extensions/installed-errors";
import type { ReportedError, ReportedRequest } from "@/extensions/types";

const globalForWorker = globalThis as unknown as { supaffiWorkerStarted?: boolean };

// Next.js's official startup hook — called once when a server instance is
// initiated. Starts the background worker that drains WebhookEvent and
// creates Commissions (ADR 0007). Gated on the Node runtime so this code
// (pg, server-side Stripe calls) never gets pulled into the Edge bundle.
//
// Next.js compiles this module for every runtime it targets, including Edge,
// and Turbopack walks the whole reachable graph for each target — static
// imports and the targets of dynamic `import()` calls alike. The NEXT_RUNTIME
// check below is a runtime guard: it stops this code from running on Edge, it
// cannot stop it from being bundled there.
//
// So nothing reachable from this file may fail to resolve on Edge. That rules
// out `@/lib/owner`, which reaches the native Argon2 binding through
// `@/lib/password` and has no working Edge build. The owner-existence check
// lives in `@/lib/ownerExists`, which imports only the database client, and
// that is what this file reaches. `@/lib/setupToken` is fine: it imports only
// `node:crypto`, which Edge warns about but resolves.
export async function register(): Promise<void> {
  // A failing or slow hook must not keep the worker from starting.
  await runHook("startup", () => installedErrors.register?.());
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (globalForWorker.supaffiWorkerStarted) return; // dev-mode Fast Refresh guard, same pattern as db.ts
  globalForWorker.supaffiWorkerStarted = true;

  // Read straight from the environment rather than through @/lib/version, to
  // keep this file's import graph as small as it is: everything reachable from
  // here is compiled for the Edge runtime too. The image bakes this in at
  // build time, so an unset value means a build made outside a release.
  console.log(`Supaffi ${process.env.SUPAFFI_VERSION?.trim() || "dev"}`);

  await announceSetupTokenIfNeeded();

  const { startWorker } = await import("@/lib/worker");
  startWorker();
}

// Every error the server catches while handling a request. Logged by Next as
// before; an installed hook sees it too, reduced so that whatever it forwards
// the error to never receives a sign-in cookie or a token from a query string.
// The error response waits on this, so a slow hook is cut off.
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const hook = installedErrors.onRequestError;
  if (!hook) return;
  await runHook("request error", () =>
    hook(reportedError(error), reportedRequest(request), {
      routerKind: context.routerKind,
      routePath: context.routePath,
      routeType: context.routeType,
      renderSource: context.renderSource,
      revalidateReason: context.revalidateReason,
    })
  );
};

const HOOK_TIMEOUT_MS = 2000;

// Headers that say what made the request and nothing about who sent it. Never
// cookie or authorization (the session), referer (the previous URL, query
// string included), or forwarding headers (client addresses).
const REPORTED_HEADERS = ["user-agent", "accept", "accept-language", "content-type"];

async function runHook(name: string, call: () => void | Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), HOOK_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([Promise.resolve().then(call), timedOut])) === "timed out") {
      console.error(`[instrumentation] ${name} hook took over ${HOOK_TIMEOUT_MS}ms, not waiting for it`);
    }
  } catch (err) {
    console.error(`[instrumentation] ${name} hook failed`, err);
  } finally {
    clearTimeout(timer);
  }
}

// Only the error's own fields: a `cause` or anything else attached to it may
// hold request data.
function reportedError(error: unknown): ReportedError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const digest = (error as { digest?: unknown }).digest;
  return {
    name: error.name,
    message: error.message,
    ...(typeof digest === "string" ? { digest } : {}),
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

function reportedRequest(request: Parameters<Instrumentation.onRequestError>[1]): ReportedRequest {
  const headers: ReportedRequest["headers"] = {};
  for (const [key, value] of Object.entries(request.headers)) {
    const name = key.toLowerCase();
    if (value !== undefined && REPORTED_HEADERS.includes(name)) headers[name] = value;
  }
  return { path: request.path.split(/[?#]/)[0], method: request.method, headers };
}

// Printed before the worker starts so it is the first thing an operator sees
// in `docker compose logs app`, and so the installer can pick it out of the
// stream without racing the worker's own output.
async function announceSetupTokenIfNeeded(): Promise<void> {
  // Dynamic, like startWorker's, for the same reason: it keeps the Prisma
  // client out of the Edge runtime's execution path. It is not what keeps
  // Argon2 out of the Edge bundle — only the import boundary above does that.
  const { ownerExists } = await import("@/lib/ownerExists");
  const { mintSetupToken } = await import("@/lib/setupToken");
  const { staticExt } = await import("@/extensions/static");

  // Owners sign up instead, so there is no wizard for a token to open.
  if (staticExt.owners.signupPath !== null) return;

  try {
    if (await ownerExists()) return;
  } catch (err) {
    // Deliberately no token: setup stays closed rather than opening on a
    // database we could not question. verifySetupToken fails closed, so the
    // wizard rejects everything until this resolves and the container
    // restarts.
    console.error(
      "[setup] could not check whether an Owner exists, so no setup token was issued. Setup stays closed until this is resolved and the container restarts.",
      err
    );
    return;
  }

  const token = mintSetupToken();
  // The dashboard address comes first because it is the one that always
  // works: it needs no DNS record and no proxy in front of it. A domain is a
  // nicety somebody set deliberately, and it is only reachable once they have
  // also pointed it here.
  const hostIp = process.env.SUPAFFI_HOST_IP?.trim();
  const dashboardPort = process.env.SUPAFFI_DASHBOARD_PORT?.trim() || "3443";
  const domain = process.env.SUPAFFI_DOMAIN?.trim();
  const url = hostIp
    ? `https://${hostIp}:${dashboardPort}/setup`
    : domain
      ? `https://${domain}/setup`
      : "this instance's /setup page";
  console.log(
    [
      "",
      "────────────────────────────────────────────────────────────────────────",
      "  This Supaffi instance has no Owner yet.",
      "",
      `  setup token: ${token}`,
      "",
      `  Open ${url} and paste it in.`,
      "  Valid until an Owner is created. Restarting issues a new one.",
      "────────────────────────────────────────────────────────────────────────",
      "",
    ].join("\n")
  );
}
