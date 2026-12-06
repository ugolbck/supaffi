// The checks live in `src/lib/affiliateInput.ts`, shared with the Owner adding
// an affiliate, and the rule a link's code must satisfy in
// `src/lib/linkCode.ts`, shared with `validateLinkInput`
// (src/lib/affiliateLink.ts), so none of them can validate differently.
// Re-exported here so callers in this directory keep importing them from the
// signup flow's own validation module.
export { validateSignupInput, type SignupInput, type SignupValidationResult } from "@/lib/affiliateInput";
export { validateCode, type CodeValidationResult } from "@/lib/linkCode";
