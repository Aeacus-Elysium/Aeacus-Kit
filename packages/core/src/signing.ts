/**
 * Keys and signatures. Every Aeacus key is a secp256k1 EVM key; every signed message is EIP-712 typed data
 * (see `hashing.ts`). A `TypedDataSigner` is anything that can sign typed data as an address: a viem local
 * account, a browser wallet, or a KMS-backed signer.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import {
  bytesToHex,
  hexToBytes,
  isAddressEqual,
  recoverTypedDataAddress,
  type Hex,
  type TypedData,
  type TypedDataDefinition,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, publicKeyToAddress, type LocalAccount } from "viem/accounts";

export { generatePrivateKey, privateKeyToAccount, type LocalAccount };

export interface TypedDataSigner {
  address: Hex;
  signTypedData<const T extends TypedData | Record<string, unknown>, P extends keyof T | "EIP712Domain">(
    typedData: TypedDataDefinition<T, P>,
  ): Promise<Hex>;
}

/** A 32-byte hex private key (with or without `0x`) as a local account. Throws on anything else. */
export function accountFromKey(privateKey: string): LocalAccount {
  const hex = privateKey.trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("expected a 32-byte hex private key");
  return privateKeyToAccount(`0x${hex}`);
}

/** The address that signed `typedData` (EOA signatures only). Throws on a malformed signature. */
export async function recoverTypedSigner(typedData: TypedDataDefinition, signature: string): Promise<Hex> {
  return recoverTypedDataAddress({ ...typedData, signature: signature as Hex } as Parameters<typeof recoverTypedDataAddress>[0]);
}

/**
 * Whether `signature` is `expected`'s EOA signature over `typedData`. False on any malformed input.
 * Contract signers (ERC-1271) are checked on-chain by the contract, not here.
 */
export async function isTypedSignatureBy(typedData: TypedDataDefinition, signature: string, expected: string): Promise<boolean> {
  try {
    return isAddressEqual(await recoverTypedSigner(typedData, signature), expected as Hex);
  } catch {
    return false;
  }
}

/** Signs 32-byte digests synchronously with a local key; for hot paths that cannot await (response hooks). */
export interface DigestSigner {
  readonly address: Hex;
  signDigest(digest: Hex): Hex;
}

/** A synchronous digest signer from a raw private key. Signatures are 65 bytes, low-s, v ∈ {27, 28}. */
export function digestSignerFromKey(privateKey: string): DigestSigner {
  const account = accountFromKey(privateKey);
  const key = hexToBytes(`0x${privateKey.trim().replace(/^0x/, "")}`);
  return {
    address: account.address,
    signDigest(digest) {
      const sig = secp256k1.sign(hexToBytes(digest), key, { lowS: true });
      return `${bytesToHex(sig.toCompactRawBytes())}${(27 + sig.recovery).toString(16)}` as Hex;
    },
  };
}

/**
 * Turns an (r, s) signature from a KMS (DER or 64-byte compact) over `digest` into a 65-byte Ethereum
 * signature by `expected`: normalizes s to the low half and finds the recovery bit. Throws when neither
 * recovery bit gives `expected`, so a KMS answering for another key is never accepted.
 */
export function ethSignatureFromRs(signature: Uint8Array, digest: Hex, expected: string): Hex {
  let sig = signature.length === 64 ? secp256k1.Signature.fromCompact(signature) : secp256k1.Signature.fromDER(signature);
  if (sig.hasHighS()) sig = sig.normalizeS();
  for (const bit of [0, 1]) {
    const pub = sig.addRecoveryBit(bit).recoverPublicKey(hexToBytes(digest)).toRawBytes(false);
    if (isAddressEqual(publicKeyToAddress(bytesToHex(pub)), expected as Hex)) {
      return `${bytesToHex(sig.toCompactRawBytes())}${(27 + bit).toString(16)}` as Hex;
    }
  }
  throw new Error(`signature does not recover to ${expected}`);
}
