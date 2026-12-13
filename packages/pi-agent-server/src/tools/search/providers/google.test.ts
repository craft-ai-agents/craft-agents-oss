import { afterEach, describe, expect, it } from 'bun:test';
import { GoogleSearchProvider } from './google.ts';
import { PI_PREFERRED_DEFAULTS, PI_PREFERRED_MINI_MODELS } from '../../../../../shared/src/config/llm-connections.ts';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const GROUNDED = {
  candidates: [{
    content: { parts: [{ text: 'Craft Agents' }] },
    groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/', title: 'Example' } }] },
  }],
};

/** Stub fetch: `answer(model)` decides each attempt's response; returns the models tried. */
function stubGemini(answer: (model: string) => Response): string[] {
  const tried: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const model = decodeURIComponent(/\/models\/([^:]+):generateContent$/.exec(url)![1]!);
    tried.push(model);
    return answer(model);
  }) as typeof fetch;
  return tried;
}

const ok = () => new Response(JSON.stringify(GROUNDED), { status: 200 });
const googleError = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { code: status, message } }), { status });

describe('GoogleSearchProvider model choice (craft-agents-oss#1191)', () => {
  it('searches with the session\'s Gemini model first', async () => {
    const tried = stubGemini(ok);
    const results = await new GoogleSearchProvider('key', { model: 'pi/gemini-4-carbon' }).search('q', 3);

    expect(tried).toEqual(['gemini-4-carbon']);
    expect(results).toEqual([{ title: 'Example', url: 'https://example.com/', description: '' }]);
  });

  it('falls back to the catalog\'s Google models without a session model, never the retired gemini-2.5-flash', async () => {
    const tried = stubGemini(ok);
    await new GoogleSearchProvider('key').search('q', 3);

    expect(tried).toEqual([PI_PREFERRED_MINI_MODELS.google![0]!]);
    expect(tried).not.toContain('gemini-2.5-flash');
  });

  it('skips a session model that is not a Gemini model (no grounding)', async () => {
    const tried = stubGemini(ok);
    await new GoogleSearchProvider('key', { model: 'gemma-4-31b-it' }).search('q', 3);

    expect(tried[0]).toBe(PI_PREFERRED_MINI_MODELS.google![0]!);
  });

  it('moves on when a model is shut down (404) or has no quota on the key\'s plan (limit: 0)', async () => {
    const tried = stubGemini(model => {
      if (model === 'gemini-old') return googleError(404, 'models/gemini-old is not found for API version v1beta');
      if (model === PI_PREFERRED_MINI_MODELS.google![0]) {
        return googleError(429, `Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: ${model}`);
      }
      return ok();
    });
    const results = await new GoogleSearchProvider('key', { model: 'gemini-old' }).search('q', 3);

    expect(tried).toEqual(['gemini-old', PI_PREFERRED_MINI_MODELS.google![0]!, PI_PREFERRED_MINI_MODELS.google![1]!]);
    expect(results[0]?.url).toBe('https://example.com/');
  });

  it('does not burn other models on a rate limit or a server error', async () => {
    for (const [status, message] of [[429, 'Resource has been exhausted (e.g. check quota).'], [500, 'Internal error']] as const) {
      const tried = stubGemini(() => googleError(status, message));
      await expect(new GoogleSearchProvider('key', { model: 'gemini-4-carbon' }).search('q', 3))
        .rejects.toThrow(`HTTP ${status}, gemini-4-carbon`);
      expect(tried).toEqual(['gemini-4-carbon']);
    }
  });

  it('tries at most 4 models before giving up', async () => {
    const tried = stubGemini(model => googleError(404, `models/${model} is not found`));
    await expect(new GoogleSearchProvider('key', { model: 'gemini-old' }).search('q', 3)).rejects.toThrow('HTTP 404');

    expect(tried).toHaveLength(4);
    expect(new Set(tried).size).toBe(4);
    expect(tried.slice(1).every(m => [...PI_PREFERRED_MINI_MODELS.google!, ...PI_PREFERRED_DEFAULTS.google!].includes(m))).toBe(true);
  });
});
