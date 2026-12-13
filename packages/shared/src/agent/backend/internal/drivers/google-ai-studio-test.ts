/**
 * Setup test for Google AI Studio (Gemini API) keys.
 *
 * One direct `generateContent` call per model instead of a Pi subprocess: it is fast, it
 * tries exactly the models it is given (the subprocess's utility query fails over to other
 * models on its own, so a pass could hide a default the key can't use), and Google's
 * structured errors tell an invalid key from a model the key can't use
 * (craft-agents-oss#1191: the default model had been shut down, and setup only said
 * "Model not found").
 */

import type { ConnectionTestResult } from '../driver-types.ts';

/** Why one model attempt failed. */
export type GoogleTestFailure = 'invalid_key' | 'model_unavailable' | 'other';

interface GoogleErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ reason?: string }>;
  };
}

function parseGoogleError(body: string): { message?: string; reason?: string } {
  try {
    const parsed = JSON.parse(body) as GoogleErrorBody;
    const reason = parsed.error?.details?.find(detail => typeof detail?.reason === 'string')?.reason;
    return { message: parsed.error?.message, reason };
  } catch {
    return {};
  }
}

/**
 * Classify a failed `generateContent` response.
 * - `invalid_key`: Google rejected the key itself (400 API_KEY_INVALID); no model will work.
 * - `model_unavailable`: the key works, but not with this model: 404 (shut down, or not
 *   served to this key) or a 429 whose quota limit is 0 (the key's plan has no quota for it).
 * - `other`: anything else (rate limit, permissions, server error); trying more models won't help.
 */
export function classifyGoogleTestFailure(status: number, body: string): GoogleTestFailure {
  const { message = '', reason } = parseGoogleError(body);
  const text = `${message} ${body}`.toLowerCase();
  if (reason === 'API_KEY_INVALID' || text.includes('api key not valid') || text.includes('api key expired')) {
    return 'invalid_key';
  }
  if (status === 404) return 'model_unavailable';
  if (status === 429 && /\blimit:\s*0\b/.test(text)) return 'model_unavailable';
  return 'other';
}

export interface GoogleAiStudioTestArgs {
  apiKey: string;
  /** e.g. https://generativelanguage.googleapis.com/v1beta */
  baseUrl: string;
  /** Models to try in order (bare or `pi/`-prefixed ids); later ones only after a model-unavailable failure. */
  models: string[];
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/**
 * Try each model until one answers. Stops at the first failure that isn't about the model.
 * On success `model` is the model that answered (as given); on failure it is the model
 * the reported error is about, the first one tried when every model was unavailable.
 */
export async function testGoogleAiStudioKey(args: GoogleAiStudioTestArgs): Promise<ConnectionTestResult> {
  const doFetch = args.fetchImpl ?? fetch;
  const base = args.baseUrl.replace(/\/+$/, '');
  const deadline = Date.now() + args.timeoutMs;
  let firstUnavailable: ConnectionTestResult | undefined;

  for (const model of args.models) {
    const bare = model.startsWith('pi/') ? model.slice(3) : model;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const res = await doFetch(`${base}/models/${encodeURIComponent(bare)}:generateContent`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          // Header, not `?key=`: keeps the key out of URLs and anything that logs them.
          'x-goog-api-key': args.apiKey,
        },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Say ok' }] }] }),
      });
      if (res.ok) return { success: true, model };

      const body = await res.text().catch(() => '');
      const failure = classifyGoogleTestFailure(res.status, body);
      const { message } = parseGoogleError(body);
      const result: ConnectionTestResult = {
        success: false,
        error: `${res.status} ${message ?? body}`.slice(0, 500),
        model: bare,
      };
      if (failure !== 'model_unavailable') return result;
      firstUnavailable ??= result;
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        return firstUnavailable ?? { success: false, error: 'Connection test timed out', model: bare };
      }
      return { success: false, error: (err as Error).message, model: bare };
    } finally {
      clearTimeout(timer);
    }
  }

  return firstUnavailable ?? { success: false, error: 'Connection test timed out' };
}
