/** Agent key wallet (MVP): a local secp256k1 key. ROADMAP K-13. */
import { accountFromKey, generatePrivateKey, type LocalAccount } from "@aeacus/core";
import type { Wallet } from "../types.ts";

export class WalletKeypair implements Wallet {
  readonly signer: LocalAccount;
  readonly #privateKey: `0x${string}`;

  /** `privateKey`: 32-byte hex. Omitted: a fresh random key (export it with `privateKey()` to keep it). */
  constructor(privateKey?: string) {
    this.#privateKey = privateKey ? (`0x${privateKey.trim().replace(/^0x/, "")}` as `0x${string}`) : generatePrivateKey();
    this.signer = accountFromKey(this.#privateKey);
  }

  address(): `0x${string}` {
    return this.signer.address;
  }

  /** The raw key, for storing a freshly generated wallet. Treat it as a secret. */
  privateKey(): `0x${string}` {
    return this.#privateKey;
  }
}
