/**
 * Embedding Service — Issue #532
 *
 * Generates 1536-dim text embeddings using OpenAI text-embedding-3-small and
 * persists them in the user_agent_memories table for cosine vector search.
 *
 * POST /api/v1/agent/memories        — upsert a memory and store its embedding
 * GET  /api/v1/agent/memories/search — semantic nearest-neighbour retrieval
 */
import {
  createLogger,
  EMBEDDING_DIMENSIONS,
  openAIEmbed,
  type OpenAIEmbedOptions,
} from "@delegolabs/utils";
import { UserMemoryStore, type EmbedText } from "./store.js";
import type { Pool } from "pg";

export { EMBEDDING_DIMENSIONS, openAIEmbed, type OpenAIEmbedOptions };

const log = createLogger("buyer-agent:embedding", process.env.LOG_LEVEL ?? "info");

// ── Types ─────────────────────────────────────────────────────────────────────

export interface UpsertMemoryWithEmbeddingInput {
  userId: string;
  category: "preference" | "constraint" | "address";
  key: string;
  value: string;
  confidence?: number;
}

export interface MemorySearchInput {
  userId: string;
  promptText: string;
  limit?: number;
  category?: "preference" | "constraint" | "address";
}

// ── Service ───────────────────────────────────────────────────────────────────

/**
 * Upserts a memory and generates + stores its embedding so it is immediately
 * searchable via cosine distance.
 */
export async function upsertMemoryWithEmbedding(
  db: Pool,
  input: UpsertMemoryWithEmbeddingInput,
  embedText: EmbedText = openAIEmbed
) {
  let embedding: number[] | undefined;

  try {
    embedding = await embedText(`${input.key}: ${input.value}`);
  } catch (err) {
    log.warn("Could not generate embedding; storing without vector", {
      userId: input.userId,
      key: input.key,
      error: (err as Error).message,
    });
  }

  const store = new UserMemoryStore(db, embedText);
  return store.upsertMemory({ ...input, embedding });
}

/**
 * Returns the top-N memories most semantically similar to `promptText`.
 * Falls back to keyword search when the OpenAI API is unavailable.
 */
export async function searchMemories(
  db: Pool,
  input: MemorySearchInput,
  embedText: EmbedText = openAIEmbed
) {
  const store = new UserMemoryStore(db, embedText);
  return store.getRelevantMemories(input.userId, input.promptText, {
    limit: input.limit ?? 5,
    category: input.category,
  });
}

// ── Validation ────────────────────────────────────────────────────────────────

const VALID_CATEGORIES = new Set(["preference", "constraint", "address"]);

export function validateUpsertMemoryInput(
  raw: Record<string, unknown>
): UpsertMemoryWithEmbeddingInput {
  for (const field of ["userId", "category", "key", "value"] as const) {
    if (!raw[field] || typeof raw[field] !== "string") {
      throw new Error(`${field} is required`);
    }
  }
  if (!VALID_CATEGORIES.has(raw.category as string)) {
    throw new Error("category must be one of: preference, constraint, address");
  }
  return {
    userId: raw.userId as string,
    category: raw.category as "preference" | "constraint" | "address",
    key: raw.key as string,
    value: raw.value as string,
    confidence: raw.confidence !== undefined ? Number(raw.confidence) : undefined,
  };
}

export function validateMemorySearchInput(
  raw: Record<string, unknown>
): MemorySearchInput {
  if (!raw.userId || typeof raw.userId !== "string") throw new Error("userId is required");
  if (!raw.promptText || typeof raw.promptText !== "string") throw new Error("promptText is required");
  return {
    userId: raw.userId,
    promptText: raw.promptText,
    limit: raw.limit !== undefined ? Math.min(20, Math.max(1, Number(raw.limit))) : 5,
    category: VALID_CATEGORIES.has(raw.category as string)
      ? (raw.category as "preference" | "constraint" | "address")
      : undefined,
  };
}
