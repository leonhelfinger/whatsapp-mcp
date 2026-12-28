/**
 * Embedding providers for semantic memory.
 *
 * Default: an offline hashed n-gram embedding (`hash-ngram-v1`, 384 dims):
 * word unigrams, word bigrams and character trigrams/4/5-grams are feature-hashed
 * into a fixed vector and L2-normalized. No model download or network access is
 * required; it captures lexical and morphological similarity.
 *
 * Optional: any OpenAI-compatible `/embeddings` endpoint (OpenAI, Ollama's
 * `/v1/embeddings`, LM Studio, vLLM, ...) via EMBEDDINGS_PROVIDER=openai,
 * EMBEDDINGS_BASE_URL, EMBEDDINGS_MODEL and EMBEDDINGS_API_KEY. Embeddings from
 * different model ids are stored separately and never compared with each other.
 */

export type EmbeddingProvider = 'hash' | 'openai';

export interface EmbeddingConfig {
  provider: EmbeddingProvider;
  model: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
}

export const HASH_EMBEDDING_MODEL = 'hash-ngram-v1';
export const HASH_EMBEDDING_DIM = 384;
const MAX_INPUT_CHARS = 4000;
const REMOTE_BATCH_SIZE = 32;

function clampTimeout(raw: string | undefined): number {
  const parsed = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 15_000;
  return Math.max(1_000, Math.min(parsed, 120_000));
}

export function getEmbeddingConfig(): EmbeddingConfig {
  const raw = (process.env.EMBEDDINGS_PROVIDER || 'hash').trim().toLowerCase();
  const provider: EmbeddingProvider = [
    'openai',
    'openai-compatible',
    'openai_compatible',
    'ollama',
  ].includes(raw)
    ? 'openai'
    : 'hash';
  const model =
    (process.env.EMBEDDINGS_MODEL || '').trim() ||
    (provider === 'hash' ? HASH_EMBEDDING_MODEL : 'text-embedding-3-small');
  return {
    provider,
    model,
    baseUrl: (process.env.EMBEDDINGS_BASE_URL || 'https://api.openai.com/v1')
      .trim()
      .replace(/\/+$/, ''),
    apiKey: (process.env.EMBEDDINGS_API_KEY || '').trim(),
    timeoutMs: clampTimeout(process.env.EMBEDDINGS_TIMEOUT_MS),
  };
}

/** Stable model identifier stored with each vector. */
export function embeddingModelId(config: EmbeddingConfig = getEmbeddingConfig()): string {
  return config.provider === 'hash' ? HASH_EMBEDDING_MODEL : `openai:${config.model}`;
}

export function getEmbeddingStatus() {
  const config = getEmbeddingConfig();
  return {
    provider: config.provider,
    model: config.model,
    model_id: embeddingModelId(config),
    dimensions: config.provider === 'hash' ? HASH_EMBEDDING_DIM : null,
    base_url: config.provider === 'openai' ? config.baseUrl : null,
  };
}

function hashFeature(feature: string): number {
  let hash = 2166136261;
  for (let index = 0; index < feature.length; index += 1) {
    hash ^= feature.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic offline embedding: feature-hashed word unigrams, bigrams and
 * character 3/4/5-grams, L2-normalized. Empty/whitespace text yields a zero
 * vector.
 */
export function hashEmbedding(text: string): number[] {
  const vector = new Float64Array(HASH_EMBEDDING_DIM);
  const normalized = text.toLowerCase().normalize('NFKC').slice(0, MAX_INPUT_CHARS);
  const tokens = normalized.match(/[\p{L}\p{N}']+/gu) ?? [];

  const addFeature = (feature: string, weight: number) => {
    const hash = hashFeature(feature);
    const index = hash % HASH_EMBEDDING_DIM;
    const sign = (hash >>> 8) & 1 ? -1 : 1;
    vector[index] += sign * weight;
  };

  for (const token of tokens) {
    if (!token) continue;
    addFeature(`w:${token}`, 1);
    const padded = `^${token}$`;
    for (let size = 3; size <= 5; size += 1) {
      for (let start = 0; start + size <= padded.length; start += 1) {
        addFeature(`c:${padded.slice(start, start + size)}`, 0.25);
      }
    }
  }
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    addFeature(`b:${tokens[index]} ${tokens[index + 1]}`, 0.6);
  }

  let norm = 0;
  for (let index = 0; index < HASH_EMBEDDING_DIM; index += 1) {
    norm += vector[index] * vector[index];
  }
  if (norm === 0) return new Array<number>(HASH_EMBEDDING_DIM).fill(0);
  const scale = 1 / Math.sqrt(norm);
  const output = new Array<number>(HASH_EMBEDDING_DIM);
  for (let index = 0; index < HASH_EMBEDDING_DIM; index += 1) {
    output[index] = vector[index] * scale;
  }
  return output;
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index];
    const bv = b[index];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function embedRemote(texts: string[], config: EmbeddingConfig): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += REMOTE_BATCH_SIZE) {
    const batch = texts.slice(start, start + REMOTE_BATCH_SIZE);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: config.model, input: batch }),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (err) {
      throw new Error(
        `Embedding request to ${config.baseUrl}/embeddings failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Embedding request failed (HTTP ${response.status}): ${body.slice(0, 300)}`
      );
    }
    const payload = (await response.json().catch(() => null)) as {
      data?: Array<{ embedding?: unknown; index?: number }>;
    } | null;
    if (!payload || !Array.isArray(payload.data) || payload.data.length !== batch.length) {
      throw new Error('Embedding response had an unexpected shape (expected one vector per input).');
    }
    const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    for (const item of sorted) {
      if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new Error('Embedding response contained an empty or malformed vector.');
      }
      vectors.push(item.embedding.map((value) => Number(value)));
    }
  }
  return vectors;
}

/** Embed one or more texts with the configured provider. */
export async function embedTexts(
  texts: string[]
): Promise<{ model: string; vectors: number[][] }> {
  const config = getEmbeddingConfig();
  const model = embeddingModelId(config);
  if (texts.length === 0) return { model, vectors: [] };
  if (config.provider === 'hash') {
    return { model, vectors: texts.map((text) => hashEmbedding(text)) };
  }
  return { model, vectors: await embedRemote(texts, config) };
}

export async function embedText(text: string): Promise<{ model: string; vector: number[] }> {
  const result = await embedTexts([text]);
  return { model: result.model, vector: result.vectors[0] };
}
