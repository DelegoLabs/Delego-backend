/**
 * Explicit re-exports for audit-chain types (Issue #942).
 * Consumers should import from "@delegolabs/types" directly.
 */
export type {
  AuditLogChainEntry,
  AuditLogChainInput,
  ChainVerificationResult,
  MerkleRootResult,
  MerklePublisherConfig,
} from "./audit.js";
