/**
 * KMS-backed seller keys (FR-S7). Keeps the seller's payout or settle key in a KMS or remote signer so no
 * secret exists on the server. Every Aeacus key is secp256k1; a KMS signs 32-byte digests, and this module
 * turns that into a viem account (transactions, EIP-712, messages).
 *
 * Providers:
 * - `http`: a remote signer at `KMS_ENDPOINT`: `GET /keys/{keyId}` → `{ address }`, `POST /sign` with
 *   `{ keyId, digest }` → `{ signature }` (65-byte hex, or 64-byte compact / DER base64). Put AWS KMS
 *   (`ECC_SECG_P256K1`), GCP Cloud KMS (`EC_SIGN_SECP256K1_SHA256`) or an HSM behind it.
 * - `remoteSignFn`: your own function, given the digest, returning any of the signature forms above.
 * - local private key, for development only.
 *
 * Every remote signature is checked to recover to the configured address before it is used, so a KMS that
 * answers for another key, or a tampered response, is never accepted. HashiCorp Vault Transit has no
 * secp256k1 keys, so it cannot hold an EVM key; put a secp256k1-capable KMS behind the HTTP signer instead.
 */
import { accountFromKey, ethSignatureFromRs } from "@aeacus/core";
import {
  hashMessage,
  hashTypedData,
  hexToBytes,
  isAddress,
  isHex,
  keccak256,
  parseSignature,
  serializeTransaction,
  type Hex,
  type LocalAccount,
} from "viem";
import { toAccount } from "viem/accounts";

export interface KmsSigner {
  getAddress(): Promise<Hex>;
  /** A 65-byte signature over a 32-byte digest, by `getAddress()`. */
  signDigest(digest: Hex): Promise<Hex>;
  /** The signer as a viem account, for wallet clients. */
  toAccount(): Promise<LocalAccount>;
  isRemote(): boolean;
}

export interface HttpKmsOptions {
  endpoint: string;
  keyId?: string;
  token?: string;
  /** Pin the address; otherwise it is fetched from the signer once. */
  address?: string;
  fetchImpl?: typeof fetch;
}

export interface KmsSignerOptions {
  kmsProvider?: "http" | "local";
  kmsKeyId?: string;
  kmsEndpoint?: string;
  kmsToken?: string;
  /** Development only: a raw private key. */
  localKey?: string;
  remoteSignFn?: (digest: Hex) => Promise<Hex | Uint8Array | string>;
  remoteAddress?: string;
  fetchImpl?: typeof fetch;
}

async function asAccount(signer: KmsSigner): Promise<LocalAccount> {
  const address = await signer.getAddress();
  return toAccount({
    address,
    signMessage: ({ message }) => signer.signDigest(hashMessage(message)),
    signTypedData: (typedData) => signer.signDigest(hashTypedData(typedData as Parameters<typeof hashTypedData>[0])),
    async signTransaction(transaction, options) {
      const serializer = options?.serializer ?? serializeTransaction;
      const signature = await signer.signDigest(keccak256(await serializer(transaction)));
      return serializer(transaction, parseSignature(signature));
    },
  });
}

export class LocalKeySigner implements KmsSigner {
  private readonly account: LocalAccount;

  constructor(privateKey: string) {
    this.account = accountFromKey(privateKey);
  }

  async getAddress(): Promise<Hex> {
    return this.account.address;
  }

  async signDigest(digest: Hex): Promise<Hex> {
    return this.account.sign!({ hash: digest });
  }

  async toAccount(): Promise<LocalAccount> {
    return this.account;
  }

  isRemote(): boolean {
    return false;
  }
}

/** Normalizes what a KMS returns into the 65-byte Ethereum form, checked against `address`. */
function normalizeSignature(raw: Hex | Uint8Array | string, digest: Hex, address: string): Hex {
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (isHex(raw)) bytes = hexToBytes(raw);
  else bytes = new Uint8Array(Buffer.from(raw, "base64"));
  if (bytes.length === 65) bytes = bytes.slice(0, 64); // re-derive v: never trust the signer's recovery byte
  return ethSignatureFromRs(bytes, digest, address);
}

export class RemoteKmsSigner implements KmsSigner {
  private address?: Hex;

  constructor(
    address: string | undefined,
    private readonly signFn: (digest: Hex) => Promise<Hex | Uint8Array | string>,
    private readonly fetchAddress?: () => Promise<string>,
  ) {
    if (address !== undefined && !isAddress(address)) throw new Error(`KMS address ${address} is not an EVM address`);
    this.address = address as Hex | undefined;
  }

  async getAddress(): Promise<Hex> {
    if (!this.address) {
      if (!this.fetchAddress) throw new Error("RemoteKmsSigner has no configured address and no way to fetch one");
      const fetched = await this.fetchAddress();
      if (!isAddress(fetched)) throw new Error(`KMS returned ${JSON.stringify(fetched)}, which is not an EVM address`);
      this.address = fetched;
    }
    return this.address;
  }

  async signDigest(digest: Hex): Promise<Hex> {
    if (!isHex(digest) || digest.length !== 66) throw new Error("digest must be 32 bytes of hex");
    const address = await this.getAddress();
    try {
      return normalizeSignature(await this.signFn(digest), digest, address);
    } catch (err) {
      throw new Error(`remote KMS signature rejected: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  toAccount(): Promise<LocalAccount> {
    return asAccount(this);
  }

  isRemote(): boolean {
    return true;
  }

  /** A signer behind an HTTP endpoint (see the module comment for the protocol). */
  static fromHttpEndpoint(options: HttpKmsOptions): RemoteKmsSigner {
    const endpoint = options.endpoint.replace(/\/+$/, "");
    const keyId = options.keyId ?? "default";
    const doFetch = options.fetchImpl ?? globalThis.fetch;
    const headers = (json: boolean): Record<string, string> => ({
      Accept: "application/json",
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    });

    const fetchAddress = async (): Promise<string> => {
      const res = await doFetch(`${endpoint}/keys/${encodeURIComponent(keyId)}`, { headers: headers(false) });
      if (!res.ok) throw new Error(`HTTP KMS get key failed (HTTP ${res.status})`);
      const json = (await res.json()) as { address?: string };
      if (!json.address) throw new Error("HTTP KMS response missing address");
      return json.address;
    };

    const sign = async (digest: Hex): Promise<string> => {
      const res = await doFetch(`${endpoint}/sign`, { method: "POST", headers: headers(true), body: JSON.stringify({ keyId, digest }) });
      if (!res.ok) throw new Error(`HTTP KMS sign failed (HTTP ${res.status})`);
      const json = (await res.json()) as { signature?: string };
      if (!json.signature) throw new Error("HTTP KMS response missing signature");
      return json.signature;
    };

    return new RemoteKmsSigner(options.address, sign, fetchAddress);
  }
}

/**
 * Resolves a signer. When a KMS is configured (`KMS_ENDPOINT`, `KMS_KEY_ID`, or `remoteSignFn`), the key is
 * used remotely and no secret is loaded. It never falls back to a local or random key when a KMS is
 * configured but incomplete.
 */
export function resolveKmsSigner(options?: KmsSignerOptions): KmsSigner {
  const env = process.env;
  const kmsKeyId = options?.kmsKeyId ?? env.KMS_KEY_ID;
  const kmsEndpoint = options?.kmsEndpoint ?? env.KMS_ENDPOINT;
  const fetchImpl = options?.fetchImpl;

  if (options?.remoteSignFn) {
    const address = options.remoteAddress ?? env.KMS_ADDRESS;
    if (!address) throw new Error("remoteSignFn needs remoteAddress (or KMS_ADDRESS)");
    return new RemoteKmsSigner(address, options.remoteSignFn);
  }
  if (env.VAULT_ADDR || kmsKeyId?.startsWith("vault:")) {
    throw new Error("HashiCorp Vault Transit has no secp256k1 keys and cannot hold an EVM key: use KMS_ENDPOINT with a secp256k1-capable signer");
  }
  if (options?.kmsProvider === "http" || kmsEndpoint) {
    if (!kmsEndpoint) throw new Error("KMS provider 'http' configured but KMS_ENDPOINT is missing");
    const address = options?.remoteAddress ?? env.KMS_ADDRESS;
    return RemoteKmsSigner.fromHttpEndpoint({
      endpoint: kmsEndpoint,
      ...(kmsKeyId ? { keyId: kmsKeyId } : {}),
      ...((options?.kmsToken ?? env.KMS_TOKEN) ? { token: options?.kmsToken ?? env.KMS_TOKEN } : {}),
      ...(address ? { address } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  if (kmsKeyId) {
    throw new Error(`KMS key '${kmsKeyId}' is configured without KMS_ENDPOINT or remoteSignFn. Refusing to sign with any local or random key.`);
  }
  const localKey = options?.localKey ?? env.SELLER_PRIVATE_KEY;
  if (localKey) return new LocalKeySigner(localKey);
  throw new Error("No seller signing key configured: set KMS_ENDPOINT (and KMS_KEY_ID), or SELLER_PRIVATE_KEY for development");
}
