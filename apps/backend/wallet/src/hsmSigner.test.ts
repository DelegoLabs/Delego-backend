import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  HsmKeySigner,
  HsmKeySignerError,
  type HSMKeySignerAdapter,
} from "./hsmSigner.js";
import { VaultService } from "./vault.js";

describe("HsmKeySigner", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  let vaultPath: string;

  beforeEach(() => {
    vaultPath = path.join(
      os.tmpdir(),
      `delego-hsm-vault-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
    );
    process.env.VAULT_FILE_PATH = vaultPath;
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.VAULT_FILE_PATH;
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    await fs.rm(vaultPath, { force: true });
  });

  it("delegates signing to the HSM client", async () => {
    const adapter: HSMKeySignerAdapter = {
      sign: vi.fn(async (data: Buffer, keyId: string) => {
        expect(keyId).toBe("hsm-key");
        return Buffer.from(`signed:${data.toString("utf8")}`);
      }),
      getPublicKey: vi.fn(async (keyId: string) => `G${keyId}`),
    };

    const signer = new HsmKeySigner({ adapter, defaultKeyId: "hsm-key" });
    const payload = Buffer.from("hsm-payload");

    await expect(signer.sign(payload, "")).resolves.toEqual(Buffer.from("signed:hsm-payload"));
    expect(adapter.sign).toHaveBeenCalledWith(payload, "hsm-key", expect.any(AbortSignal));
  });

  it("falls back to vault in development when the HSM adapter errors", async () => {
    const keypair = Keypair.random();
    const vault = new VaultService();
    await vault.storeKey(keypair.publicKey(), keypair.secret());

    process.env.NODE_ENV = "development";

    const adapter: HSMKeySignerAdapter = {
      sign: vi.fn(async () => {
        throw new Error("connection refused");
      }),
      getPublicKey: vi.fn(async () => {
        throw new Error("connection refused");
      }),
    };

    const signer = new HsmKeySigner({ adapter, fallbackVault: vault });
    const payload = Buffer.from("fallback-payload");

    const signature = await signer.sign(payload, keypair.publicKey());

    expect(signature).toBeInstanceOf(Buffer);
    expect(signature.length).toBe(64);
    expect(keypair.verify(payload, signature)).toBe(true);
  });

  it("maps timeout expiration to HSM_REQUEST_TIMEOUT and cancels the adapter", async () => {
    vi.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    const adapter: HSMKeySignerAdapter = {
      sign: vi.fn(async (_data, _keyId, signal) => {
        receivedSignal = signal;
        await new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        });
        return Buffer.alloc(64);
      }),
      getPublicKey: vi.fn(async () => "public-key"),
    };
    const signer = new HsmKeySigner({ adapter, timeoutMs: 100 });
    const pending = signer.sign(Buffer.from("payload"), "key-1");
    const assertion = expect(pending).rejects.toMatchObject({ code: "HSM_REQUEST_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(100);

    await assertion;
    expect(receivedSignal?.aborted).toBe(true);
    vi.useRealTimers();
  });

  it("clears timeout resources after a successful request", async () => {
    vi.useFakeTimers();
    const adapter: HSMKeySignerAdapter = {
      sign: vi.fn(async () => Buffer.from("signature")),
      getPublicKey: vi.fn(async () => "public-key"),
    };
    const signer = new HsmKeySigner({ adapter, timeoutMs: 1000 });
    await expect(signer.sign(Buffer.from("payload"), "key-1")).resolves.toEqual(
      Buffer.from("signature")
    );
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  it("preserves unavailable causes and unknown key versions", async () => {
    const cause = new Error("ECONNREFUSED");
    const unavailable = new HsmKeySignerError("HSM is unreachable", "HSM_UNAVAILABLE", true, {
      cause,
    });
    const unavailableAdapter: HSMKeySignerAdapter = {
      sign: vi.fn(async () => { throw unavailable; }),
      getPublicKey: vi.fn(async () => "key"),
    };
    await expect(
      new HsmKeySigner({ adapter: unavailableAdapter }).sign(Buffer.from("payload"), "key")
    ).rejects.toMatchObject({ code: "HSM_UNAVAILABLE", cause });

    const unknownAdapter: HSMKeySignerAdapter = {
      sign: vi.fn(async () => {
        throw new HsmKeySignerError("Unknown key", "HSM_UNKNOWN_KEY_VERSION");
      }),
      getPublicKey: vi.fn(async () => "key"),
    };
    await expect(
      new HsmKeySigner({ adapter: unknownAdapter }).sign(Buffer.from("payload"), "missing")
    ).rejects.toMatchObject({ code: "HSM_UNKNOWN_KEY_VERSION" });
  });
});
