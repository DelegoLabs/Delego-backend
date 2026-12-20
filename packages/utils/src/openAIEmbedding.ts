import { createLogger } from "./logger.js";

const log = createLogger("utils:openai-embedding", process.env.LOG_LEVEL ?? "info");

export const EMBEDDING_DIMENSIONS = 1536;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_MAX_DELAY_MS = 4000;

export interface OpenAIEmbedOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Calls the OpenAI embeddings endpoint and returns a validated 1536-dim vector. */
export async function openAIEmbed(
  text: string,
  options: OpenAIEmbedOptions = {},
): Promise<number[]> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured");

  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const sleep = options.sleep ?? defaultSleep;

  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "text-embedding-3-small", input: text }),
    });

    if (response.ok) {
      const json = (await response.json()) as {
        data?: Array<{ embedding?: unknown }>;
      };
      const embedding = json.data?.[0]?.embedding;
      if (
        !Array.isArray(embedding) ||
        embedding.length !== EMBEDDING_DIMENSIONS ||
        !embedding.every((n) => typeof n === "number" && Number.isFinite(n))
      ) {
        throw new Error("Unexpected embedding shape from OpenAI");
      }
      return embedding;
    }

    const body = await response.text();
    lastError = new Error(`OpenAI embeddings error ${response.status}: ${body}`);
    if (!isRetryableStatus(response.status) || attempt === maxRetries) throw lastError;

    const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    log.warn("Transient OpenAI embeddings error; retrying", {
      status: response.status,
      attempt: attempt + 1,
      maxRetries,
      delayMs,
    });
    await sleep(delayMs);
  }

  throw lastError ?? new Error("OpenAI embeddings request failed");
}
