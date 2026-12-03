"use server";

import { signIn } from "@/lib/auth";
import { AuthError } from "next-auth";
import { safeReturnTo } from "@/lib/middlewareLogic";

export async function login(
  _prevState: { error: string },
  formData: FormData
): Promise<{ error: string } | never> {
  try {
    await signIn("credentials", {
      email: formData.get("email"),
      password: formData.get("password"),
      // Back to an AI assistant's approval page when that is where the
      // Owner was sent from, otherwise the dashboard.
      redirectTo: safeReturnTo(formData.get("next")) ?? "/dashboard",
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return { error: "Incorrect email or password" };
    }
    throw err; // Auth.js throws a redirect internally on success — must re-throw, not swallow
  }
  return { error: "" }; // unreachable on success (signIn redirects), keeps TypeScript happy
}
