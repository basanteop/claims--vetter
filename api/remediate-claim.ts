import { enforceApiGuard, handleRemediateClaim } from '../lib/api.ts';

// Gemini remediation calls with model fallback retries can exceed the default
// serverless duration.
export const maxDuration = 60;

export default function handler(req: any, res: any) {
  if (enforceApiGuard(req, res)) return;
  return handleRemediateClaim(req, res);
}
