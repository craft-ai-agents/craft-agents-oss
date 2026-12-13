import { afterEach, describe, expect, it } from 'bun:test';
import { piDriver, setupTestModelCandidates } from './pi.ts';
import '../../../../../tests/setup/register-pi-model-resolver.ts';
import { PI_PREFERRED_DEFAULTS, getDefaultModelForConnection, getDefaultModelsForConnection } from '../../../../config/llm-connections.ts';

describe('piDriver.buildRuntime custom endpoint models', () => {
  it('preserves explicit per-model supportsImages values', () => {
    const runtime = piDriver.buildRuntime({
      context: {
        provider: 'pi',
        authType: 'api_key',
        resolvedModel: 'vision-model',
        capabilities: { needsHttpPoolServer: false },
        connection: {
          slug: 'custom-endpoint',
          name: 'Custom Endpoint',
          providerType: 'pi',
          authType: 'api_key',
          baseUrl: 'http://127.0.0.1:11111/v1',
          customEndpoint: { api: 'anthropic-messages', supportsImages: true },
          models: [
            { id: 'vision-model', contextWindow: 262_144, supportsImages: true },
            { id: 'text-only-model', supportsImages: false },
            { id: 'plain-model' },
          ],
          createdAt: Date.now(),
        } as any,
      },
      coreConfig: {} as any,
      hostRuntime: {} as any,
      resolvedPaths: {
        piServerPath: '/tmp/pi-agent-server.js',
        interceptorBundlePath: '/tmp/interceptor.cjs',
        nodeRuntimePath: '/usr/bin/node',
      },
    });

    expect(runtime.customModels).toEqual([
      { id: 'vision-model', contextWindow: 262_144, supportsImages: true },
      { id: 'text-only-model', supportsImages: false },
      'plain-model',
    ]);
  });
});

describe('piDriver.fetchModels', () => {
  // The model refresh keeps a connection's default only while the list still has it, and
  // otherwise takes the first model. In the catalog's alphabetical order that was a mini
  // model: ChatGPT connections left on gpt-5.5 (dropped in Pi 1.4) moved to gpt-5.6-luna.
  it("lists a provider's models in Craft's preference order", async () => {
    const { models } = await piDriver.fetchModels!({
      connection: { slug: 'chatgpt', name: 'ChatGPT', providerType: 'pi', authType: 'oauth', piAuthProvider: 'openai-codex', defaultModel: 'pi/gpt-5.5', createdAt: 0 } as any,
      credentials: {},
      timeoutMs: 1_000,
      hostRuntime: {} as any,
      resolvedPaths: {} as any,
    });

    expect(models[0]!.id).toBe(getDefaultModelForConnection('pi', 'openai-codex'));
    expect(models.map(m => m.id)).toEqual(
      getDefaultModelsForConnection('pi', 'openai-codex').map(m => typeof m === 'string' ? m : m.id),
    );
  });
});

describe('setupTestModelCandidates', () => {
  it('tries only the model the user picked', () => {
    expect(setupTestModelCandidates('google', 'pi/gemini-3.6-flash', false)).toEqual(['pi/gemini-3.6-flash']);
  });

  it("follows the provider default with the provider's preferred models, never a retired one", () => {
    const defaultModel = getDefaultModelForConnection('pi', 'google');
    const candidates = setupTestModelCandidates('google', defaultModel, true);

    expect(candidates[0]).toBe(defaultModel);
    expect(candidates.map(id => id.replace(/^pi\//, ''))).toEqual(
      PI_PREFERRED_DEFAULTS.google!.filter(id => getDefaultModelsForConnection('pi', 'google').some(m => (typeof m === 'string' ? m : m.id) === `pi/${id}`)),
    );
    expect(candidates).not.toContain('pi/gemini-2.5-flash');
    expect(candidates).not.toContain('pi/gemini-2.5-pro');
  });
});

describe('piDriver.testConnection for Google AI Studio (craft-agents-oss#1191)', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const testGoogle = (model: string, allowModelFallback: boolean) => piDriver.testConnection!({
    provider: 'pi',
    apiKey: 'AIza-test',
    model,
    allowModelFallback,
    connection: { providerType: 'pi', piAuthProvider: 'google' },
    timeoutMs: 5_000,
    hostRuntime: {} as any,
    resolvedPaths: {} as any,
  });

  it('calls Google directly and settles on the next preferred model when the default has no quota', async () => {
    const tried: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      expect(url.startsWith('https://generativelanguage.googleapis.com/v1beta/models/')).toBe(true);
      const model = /\/models\/([^:]+):/.exec(url)![1]!;
      tried.push(model);
      return tried.length === 1
        ? new Response(JSON.stringify({ error: { code: 429, message: `Quota exceeded, limit: 0, model: ${model}` } }), { status: 429 })
        : new Response('{}', { status: 200 });
    }) as typeof fetch;

    const defaultModel = getDefaultModelForConnection('pi', 'google');
    const result = await testGoogle(defaultModel, true);
    const secondPreferred = setupTestModelCandidates('google', defaultModel, true)[1];

    expect(result).toEqual({ success: true, model: secondPreferred });
    expect(tried).toHaveLength(2);
  });

  it('does not swap a model the user picked', async () => {
    const tried: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      tried.push(String(input));
      return new Response(JSON.stringify({ error: { code: 404, message: 'models/gemini-3.6-flash is not found' } }), { status: 404 });
    }) as typeof fetch;

    const result = await testGoogle('pi/gemini-3.6-flash', false);

    expect(result).toEqual({ success: false, error: '404 models/gemini-3.6-flash is not found', model: 'gemini-3.6-flash' });
    expect(tried).toHaveLength(1);
  });
});
