import { describe, expect, it } from 'bun:test';
import { classifyGoogleTestFailure, testGoogleAiStudioKey } from './google-ai-studio-test.ts';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** Google's error bodies, shaped like the live API's. */
const INVALID_KEY = JSON.stringify({
  error: {
    code: 400,
    message: 'API key not valid. Please pass a valid API key.',
    status: 'INVALID_ARGUMENT',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
  },
});
const notFound = (model: string) => JSON.stringify({
  error: { code: 404, message: `models/${model} is not found for API version v1beta, or is not supported for generateContent.`, status: 'NOT_FOUND' },
});
const noQuota = (model: string) => JSON.stringify({
  error: { code: 429, message: `You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: ${model}`, status: 'RESOURCE_EXHAUSTED' },
});
const RATE_LIMITED = JSON.stringify({
  error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' },
});

interface Call { url: string; key: string | null; body: unknown }

function fakeGoogle(answer: (model: string) => { status: number; body: string }) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, key: new Headers(init?.headers).get('x-goog-api-key'), body: JSON.parse(String(init?.body)) });
    const model = decodeURIComponent(/\/models\/([^:]+):generateContent$/.exec(url)![1]!);
    const { status, body } = answer(model);
    return new Response(body, { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('classifyGoogleTestFailure', () => {
  it('tells an invalid key from a model the key cannot use', () => {
    expect(classifyGoogleTestFailure(400, INVALID_KEY)).toBe('invalid_key');
    expect(classifyGoogleTestFailure(404, notFound('gemini-2.5-flash'))).toBe('model_unavailable');
    expect(classifyGoogleTestFailure(429, noQuota('gemini-4-carbon'))).toBe('model_unavailable');
  });

  it('leaves rate limits and other failures alone', () => {
    expect(classifyGoogleTestFailure(429, RATE_LIMITED)).toBe('other');
    expect(classifyGoogleTestFailure(403, '{"error":{"code":403,"message":"Permission denied"}}')).toBe('other');
    expect(classifyGoogleTestFailure(500, 'not json')).toBe('other');
  });
});

describe('testGoogleAiStudioKey (craft-agents-oss#1191)', () => {
  it('passes on the first model that answers, sending the key as a header', async () => {
    const { calls, fetchImpl } = fakeGoogle(() => ({ status: 200, body: '{}' }));
    const result = await testGoogleAiStudioKey({ apiKey: 'AIza-test', baseUrl: `${BASE}/`, models: ['pi/gemini-4-hydrogen', 'pi/gemini-4-carbon'], timeoutMs: 5_000, fetchImpl });

    expect(result).toEqual({ success: true, model: 'pi/gemini-4-hydrogen' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/models/gemini-4-hydrogen:generateContent`);
    expect(calls[0]!.url).not.toContain('AIza-test');
    expect(calls[0]!.key).toBe('AIza-test');
  });

  it('moves on from a shut-down model or one without quota, and reports the one that answered', async () => {
    const { calls, fetchImpl } = fakeGoogle(model => {
      if (model === 'gemini-old') return { status: 404, body: notFound(model) };
      if (model === 'gemini-4-hydrogen') return { status: 429, body: noQuota(model) };
      return { status: 200, body: '{}' };
    });
    const result = await testGoogleAiStudioKey({ apiKey: 'k', baseUrl: BASE, models: ['pi/gemini-old', 'pi/gemini-4-hydrogen', 'pi/gemini-3.8-flash'], timeoutMs: 5_000, fetchImpl });

    expect(result).toEqual({ success: true, model: 'pi/gemini-3.8-flash' });
    expect(calls.map(c => c.url.split('/models/')[1])).toEqual([
      'gemini-old:generateContent', 'gemini-4-hydrogen:generateContent', 'gemini-3.8-flash:generateContent',
    ]);
  });

  it('stops at an invalid key without trying other models', async () => {
    const { calls, fetchImpl } = fakeGoogle(() => ({ status: 400, body: INVALID_KEY }));
    const result = await testGoogleAiStudioKey({ apiKey: 'bad', baseUrl: BASE, models: ['a', 'b'], timeoutMs: 5_000, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toBe('400 API key not valid. Please pass a valid API key.');
    expect(calls).toHaveLength(1);
  });

  it('stops at a rate limit, which another model would not fix', async () => {
    const { calls, fetchImpl } = fakeGoogle(() => ({ status: 429, body: RATE_LIMITED }));
    const result = await testGoogleAiStudioKey({ apiKey: 'k', baseUrl: BASE, models: ['a', 'b'], timeoutMs: 5_000, fetchImpl });

    expect(result).toEqual({ success: false, error: '429 Resource has been exhausted (e.g. check quota).', model: 'a' });
    expect(calls).toHaveLength(1);
  });

  it('reports the first model when no candidate is available, naming it', async () => {
    const { fetchImpl } = fakeGoogle(model => ({ status: 404, body: notFound(model) }));
    const result = await testGoogleAiStudioKey({ apiKey: 'k', baseUrl: BASE, models: ['pi/gemini-2.5-flash', 'pi/gemini-2.5-pro'], timeoutMs: 5_000, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.model).toBe('gemini-2.5-flash');
    expect(result.error).toContain('404 models/gemini-2.5-flash is not found');
  });

  it('reports a network failure as is', async () => {
    const fetchImpl = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const result = await testGoogleAiStudioKey({ apiKey: 'k', baseUrl: BASE, models: ['a'], timeoutMs: 5_000, fetchImpl });

    expect(result).toEqual({ success: false, error: 'fetch failed', model: 'a' });
  });
});
