import type { VaultService } from "./vault.js";

export interface HSMKeySignerAdapter {
  sign(data: Buffer, keyId: string, signal?: AbortSignal): Promise<Buffer>;
  getPublicKey(keyId: string, signal?: AbortSignal): Promise<string>;
}

export interface HsmKeySignerOptions {
  adapter?: HSMKeySignerAdapter;
  fallbackVault?: Pick<VaultService, "getKey" | "listPublicKeys">;
  defaultKeyId?: string;
  enabled?: boolean;
  /** Per-request HSM timeout. Default: 5000 ms. */
  timeoutMs?: number;
}

export type HsmSignerErrorCode =
  | "HSM_REQUEST_TIMEOUT"
  | "HSM_UNAVAILABLE"
  | "HSM_UNKNOWN_KEY_VERSION"
  | "KEY_SIGNER_MISSING_KEY_ID"
  | "KEY_SIGNER_EMPTY_SIGNATURE"
  | "KEY_SIGNER_EMPTY_PUBLIC_KEY"
  | "KEY_SIGNER_KEY_NOT_FOUND";

export class HsmKeySignerError extends Error {
  constructor(
    message: string,
    public readonly code: HsmSignerErrorCode | string,
    public readonly retryable = false,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "HsmKeySignerError";
  }
}

export { HsmKeySignerError as HsmSignerError };

function isDevelopmentEnvironment(): boolean {
  return ["development", "dev", "test"].includes((process.env.NODE_ENV ?? "").toLowerCase());
}

function resolveBoolean(value: boolean | undefined, fallback: boolean): boolean {
  return value ?? fallback;
}

function resolveEffectiveKeyId(requestedKeyId: string, defaultKeyId: string): string {
  const effective = requestedKeyId.trim() || defaultKeyId.trim();
  if (!effective) {
    throw new HsmKeySignerError("keyId is required", "KEY_SIGNER_MISSING_KEY_ID");
  }
  return effective;
}

function buildDefaultAdapter(_timeoutMs: number): HSMKeySignerAdapter {
  const endpoint = process.env.WALLET_HSM_ENDPOINT?.trim();
  const token = process.env.WALLET_HSM_TOKEN?.trim() || process.env.WALLET_HSM_API_KEY?.trim();

  if (!endpoint) {
    return {
      sign: async () => {
        throw new HsmKeySignerError(
          "WALLET_HSM_ENDPOINT is not configured",
          "KEY_SIGNER_HSM_UNAVAILABLE",
          true
        );
      },
      getPublicKey: async () => {
        throw new HsmKeySignerError(
          "WALLET_HSM_ENDPOINT is not configured",
          "KEY_SIGNER_HSM_UNAVAILABLE",
          true
        );
      },
    };
  }

  return {
    async sign(data: Buffer, keyId: string, signal?: AbortSignal): Promise<Buffer> {
      let response: Response;
      try {
        response = await fetch(`${endpoint.replace(/\/$/, "")}/sign`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ keyId, data: data.toString("base64") }),
          signal,
        });
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new HsmKeySignerError("HSM signing request timed out", "HSM_REQUEST_TIMEOUT", true, {
            cause: error,
          });
        }
        throw new HsmKeySignerError("HSM is unreachable or unavailable", "HSM_UNAVAILABLE", true, {
          cause: error,
        });
      }

      if (!response.ok) {
        if (response.status === 404) {
          throw new HsmKeySignerError(
            "Unknown or unsupported HSM key version",
            "HSM_UNKNOWN_KEY_VERSION",
            false
          );
        }
        throw new HsmKeySignerError(
          `HSM signing request failed with status ${response.status}`,
          "HSM_UNAVAILABLE",
          true
        );
      }

      const payload = (await response.json().catch(() => ({}))) as { signature?: string };
      if (typeof payload.signature !== "string" || payload.signature.trim() === "") {
        throw new HsmKeySignerError("HSM returned an empty signature", "KEY_SIGNER_EMPTY_SIGNATURE");
      }

      return Buffer.from(payload.signature, "base64");
    },
    async getPublicKey(keyId: string, signal?: AbortSignal): Promise<string> {
      let response: Response;
      try {
        response = await fetch(`${endpoint.replace(/\/$/, "")}/public-key/${encodeURIComponent(keyId)}`, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          signal,
        });
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new HsmKeySignerError("HSM request timed out", "HSM_REQUEST_TIMEOUT", true, {
            cause: error,
          });
        }
        throw new HsmKeySignerError("HSM is unreachable or unavailable", "HSM_UNAVAILABLE", true, {
          cause: error,
        });
      }

      if (!response.ok) {
        if (response.status === 404) {
          throw new HsmKeySignerError(
            "Unknown or unsupported HSM key version",
            "HSM_UNKNOWN_KEY_VERSION",
            false
          );
        }
        throw new HsmKeySignerError(
          `HSM public key request failed with status ${response.status}`,
          "HSM_UNAVAILABLE",
          true
        );
      }

      const payload = (await response.json().catch(() => ({}))) as { publicKey?: string };
      if (typeof payload.publicKey !== "string" || payload.publicKey.trim() === "") {
        throw new HsmKeySignerError("HSM returned an empty public key", "KEY_SIGNER_EMPTY_PUBLIC_KEY");
      }

      return payload.publicKey;
    },
  };
}

export class HsmKeySigner {
  private readonly adapter: HSMKeySignerAdapter;
  private readonly fallbackVault?: Pick<VaultService, "getKey" | "listPublicKeys">;
  private readonly defaultKeyId: string;
  private readonly enabled: boolean;
  private readonly timeoutMs: number;

  constructor(options: HsmKeySignerOptions = {}) {
    const fallbackEnabled = resolveBoolean(options.enabled, true);
    const timeoutMs =
      options.timeoutMs ??
      (Number(process.env.WALLET_HSM_TIMEOUT_MS) || 5000);
    this.timeoutMs =
      Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
    this.adapter = options.adapter ?? buildDefaultAdapter(this.timeoutMs);
    this.fallbackVault = options.fallbackVault;
    this.defaultKeyId = options.defaultKeyId ?? process.env.WALLET_HSM_KEY_ID ?? "";
    this.enabled = fallbackEnabled && (process.env.WALLET_HSM_ENABLED?.trim().toLowerCase() !== "false");
  }

  private async executeWithTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new HsmKeySignerError(
          "HSM request timed out",
          "HSM_REQUEST_TIMEOUT",
          true
        ));
      }, this.timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([operation(controller.signal), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private shouldFallback(error: unknown): boolean {
    if (!this.fallbackVault) {
      return false;
    }
    if (
      error instanceof HsmKeySignerError &&
      (error.code === "HSM_UNAVAILABLE" || error.code === "HSM_REQUEST_TIMEOUT")
    ) {
      return true;
    }
    if (error instanceof HsmKeySignerError) {
      return false;
    }
    if (isDevelopmentEnvironment()) {
      return true;
    }

    const message = error instanceof Error ? error.message : String(error);
    return message.toLowerCase().includes("connection") || message.toLowerCase().includes("refused");
  }

  private async fallbackSign(data: Buffer, keyId: string): Promise<Buffer> {
    const resolvedKeyId = resolveEffectiveKeyId(keyId, this.defaultKeyId);
    const secret = await this.fallbackVault!.getKey(resolvedKeyId);
    const { Keypair } = await import("@stellar/stellar-sdk");
    return Buffer.from(Keypair.fromSecret(secret).sign(data));
  }

  private async fallbackGetPublicKey(keyId: string): Promise<string> {
    const resolvedKeyId = resolveEffectiveKeyId(keyId, this.defaultKeyId);
    const keys = await this.fallbackVault!.listPublicKeys();
    if (!keys.includes(resolvedKeyId)) {
      throw new HsmKeySignerError(`Key not found in vault: ${resolvedKeyId}`, "KEY_SIGNER_KEY_NOT_FOUND");
    }
    return resolvedKeyId;
  }

  async sign(data: Buffer, keyId: string): Promise<Buffer> {
    if (!this.enabled) {
      return this.fallbackSign(data, keyId);
    }

    try {
      return await this.executeWithTimeout((signal) =>
        this.adapter.sign(data, resolveEffectiveKeyId(keyId, this.defaultKeyId), signal)
      );
    } catch (error) {
      if (error instanceof HsmKeySignerError) {
        if (this.shouldFallback(error)) {
          return this.fallbackSign(data, keyId);
        }
        throw error;
      }
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
        throw new HsmKeySignerError("HSM request timed out", "HSM_REQUEST_TIMEOUT", true, {
          cause: error,
        });
      }
      if (
        error instanceof Error &&
        (error.message.toLowerCase().includes("network") ||
          error.message.toLowerCase().includes("connection") ||
          error.message.toLowerCase().includes("refused"))
      ) {
        const unavailable = new HsmKeySignerError("HSM is unreachable or unavailable", "HSM_UNAVAILABLE", true, {
          cause: error,
        });
        if (this.shouldFallback(unavailable)) {
          return this.fallbackSign(data, keyId);
        }
        throw unavailable;
      }
      if (this.shouldFallback(error)) {
        return this.fallbackSign(data, keyId);
      }
      throw error;
    }
  }

  async getPublicKey(keyId: string): Promise<string> {
    if (!this.enabled) {
      return this.fallbackGetPublicKey(keyId);
    }

    try {
      return await this.executeWithTimeout((signal) =>
        this.adapter.getPublicKey(resolveEffectiveKeyId(keyId, this.defaultKeyId), signal)
      );
    } catch (error) {
      if (error instanceof HsmKeySignerError) {
        if (this.shouldFallback(error)) {
          return this.fallbackGetPublicKey(keyId);
        }
        throw error;
      }
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
        throw new HsmKeySignerError("HSM request timed out", "HSM_REQUEST_TIMEOUT", true, {
          cause: error,
        });
      }
      if (
        error instanceof Error &&
        (error.message.toLowerCase().includes("network") ||
          error.message.toLowerCase().includes("connection") ||
          error.message.toLowerCase().includes("refused"))
      ) {
        const mapped = new HsmKeySignerError("HSM is unreachable or unavailable", "HSM_UNAVAILABLE", true, {
          cause: error,
        });
        if (this.shouldFallback(mapped)) {
          return this.fallbackGetPublicKey(keyId);
        }
        throw mapped;
      }
      if (this.shouldFallback(error)) {
        return this.fallbackGetPublicKey(keyId);
      }
      throw error;
    }
  }
}
