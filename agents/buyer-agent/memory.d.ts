import type { Pool } from "pg";

export type MemoryCategory = "preference" | "constraint" | "address";

export interface UserMemoryItem {
  id: string;
  userId: string;
  category: MemoryCategory;
  key: string;
  value: string;
  confidence: number;
}

export interface UpsertMemoryWithEmbeddingInput {
  userId: string;
  category: MemoryCategory;
  key: string;
  value: string;
  confidence?: number;
}

export interface MemorySearchInput {
  userId: string;
  promptText: string;
  limit?: number;
  category?: MemoryCategory;
}

export function upsertMemoryWithEmbedding(
  db: Pool,
  input: UpsertMemoryWithEmbeddingInput,
): Promise<UserMemoryItem>;

export function searchMemories(
  db: Pool,
  input: MemorySearchInput,
): Promise<UserMemoryItem[]>;

export function validateUpsertMemoryInput(
  raw: Record<string, unknown>,
): UpsertMemoryWithEmbeddingInput;

export function validateMemorySearchInput(
  raw: Record<string, unknown>,
): MemorySearchInput;
