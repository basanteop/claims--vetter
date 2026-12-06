import { enforceApiGuard, handleExtractPdfRules } from '../lib/api.ts';

// Gemini extraction calls with model fallback retries can exceed the default
// serverless duration.
export const maxDuration = 60;

export default function handler(req: any, res: any) {
  if (enforceApiGuard(req, res)) return;
  return handleExtractPdfRules(req, res);
}
