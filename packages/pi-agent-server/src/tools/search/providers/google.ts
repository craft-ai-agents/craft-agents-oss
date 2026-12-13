/**
 * Google search provider — uses Gemini API with native Google Search grounding.
 *
 * Makes a separate Gemini API call with `{ googleSearch: {} }` as a tool.
 * The Gemini API doesn't allow combining `googleSearch` grounding with function
 * calling in the same request, so this runs as a side-call.
 *
 * Model: derived from the connection, NOT hardcoded. The pinned `gemini-2.5-flash` broke
 * Google search when Google shut it down on 2026-12-01 (craft-agents-oss#1191; the same
 * outage as craft-agents-oss#1023 on ChatGPT). The session's Gemini model is tried first,
 * then the shared catalog's Google utility and default models; a model the key can't use
 * moves on to the next candidate (see SEARCH_PAYLOAD_CONTRACT.md).
 */

import type { WebSearchProvider, WebSearchResult } from '../types.ts';
import { isModelRejectionError } from '../../../model-resolution.ts';
import { stripPiPrefix } from '../../../custom-endpoint-models.ts';
import { PI_PREFERRED_DEFAULTS, PI_PREFERRED_MINI_MODELS } from '../../../../../shared/src/config/llm-connections.ts';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// Catalog fallbacks after the session's model: the cheap utility models, then the defaults.
const GOOGLE_SEARCH_MODELS: readonly string[] = [
  ...(PI_PREFERRED_MINI_MODELS.google ?? []),
  ...(PI_PREFERRED_DEFAULTS.google ?? []),
];
// Bound the failover chain, as ChatGPT search does: each refused model is a round-trip.
const MAX_MODEL_CANDIDATES = 4;
const ERROR_TEXT_LIMIT = 300;

interface GroundingChunk {
  web?: { uri?: string; title?: string };
}

interface GroundingMetadata {
  groundingChunks?: GroundingChunk[];
  searchEntryPoint?: { renderedContent?: string };
  webSearchQueries?: string[];
}

/**
 * The key works but not with this model: shut down or not served to it (404), no quota on
 * the key's plan (429, `limit: 0`), or a refusal that names the model (e.g. no grounding).
 */
function isUnusableModel(status: number, errorText: string, model: string): boolean {
  if (status === 404) return true;
  if (status === 429) return /\blimit:\s*0\b/.test(errorText);
  return status === 400 && isModelRejectionError(errorText, model);
}

export class GoogleSearchProvider implements WebSearchProvider {
  name = 'Google';

  constructor(
    private apiKey: string,
    private options?: { model?: string },
  ) {}

  async search(query: string, count: number): Promise<WebSearchResult[]> {
    const refusals: string[] = [];
    for (const model of this.candidateModels()) {
      const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: query }] }],
          tools: [{ googleSearch: {} }],
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        const error = `Google Search failed (HTTP ${response.status}, ${model}): ${errorText.slice(0, ERROR_TEXT_LIMIT)}`;
        if (!isUnusableModel(response.status, errorText, model)) throw new Error(error);
        refusals.push(error);
        continue;
      }

      return toSearchResults((await response.json()) as any, query, count);
    }
    throw new Error(refusals.join('\n'));
  }

  /**
   * The session's model first when it is a Gemini model (grounding is a Gemini feature),
   * then the catalog fallbacks; bare ids, de-duplicated, at most MAX_MODEL_CANDIDATES.
   */
  private candidateModels(): string[] {
    const active = this.options?.model ? stripPiPrefix(this.options.model) : undefined;
    const ordered = [active?.startsWith('gemini-') ? active : undefined, ...GOOGLE_SEARCH_MODELS];
    const models: string[] = [];
    for (const raw of ordered) {
      if (!raw) continue;
      const bare = stripPiPrefix(raw);
      if (!models.includes(bare)) models.push(bare);
    }
    return models.slice(0, MAX_MODEL_CANDIDATES);
  }
}

function toSearchResults(data: any, query: string, count: number): WebSearchResult[] {
  const candidate = data.candidates?.[0];
  if (!candidate?.content?.parts?.length) {
    throw new Error(`Google Search returned no results for "${query}"`);
  }

  // Extract the grounded text response
  const text = candidate.content.parts
    .map((p: any) => p.text || '')
    .join('')
    .trim();

  // Extract source citations from grounding metadata
  const metadata: GroundingMetadata | undefined = candidate.groundingMetadata;
  const chunks = metadata?.groundingChunks?.filter(
    (c: GroundingChunk) => c.web?.uri,
  ) || [];

  if (chunks.length > 0) {
    return chunks.slice(0, count).map((c) => ({
      title: c.web!.title || c.web!.uri!,
      url: c.web!.uri!,
      description: '',
    }));
  }

  // Fallback: return the grounded text as a single result
  return [
    {
      title: `Search results for "${query}"`,
      url: '',
      description: text.slice(0, 500),
    },
  ];
}
