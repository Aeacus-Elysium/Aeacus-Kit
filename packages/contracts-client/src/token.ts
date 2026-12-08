/** The ERC-20 surface Aeacus uses (USDC on Elysium: 6 decimals, EIP-2612 permit), and Permit2 reads. */
import { hashDomain, parseAbi, type Hex, type PublicClient, type TypedDataDomain } from "viem";

export const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function transfer(address to, uint256 value) returns (bool)",
  "function nonces(address owner) view returns (uint256)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
]);

export const permit2Abi = parseAbi([
  "function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
]);

const DOMAIN_TYPES = {
  EIP712Domain: [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ],
} as const;

/**
 * The token's EIP-2612 domain. Bridged tokens often expose `DOMAIN_SEPARATOR()` but not `eip712Domain()`, so
 * this rebuilds the domain from `name()` and the usual versions and keeps the one whose hash matches.
 */
export async function resolvePermitDomain(client: PublicClient, token: string, chainId: number): Promise<TypedDataDomain> {
  const address = token as Hex;
  const [name, separator] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "name" }),
    client.readContract({ address, abi: erc20Abi, functionName: "DOMAIN_SEPARATOR" }),
  ]);
  for (const version of ["1", "2"]) {
    const domain = { name, version, chainId, verifyingContract: address };
    if (hashDomain({ domain: { ...domain, chainId: BigInt(chainId) }, types: DOMAIN_TYPES }) === separator) return domain;
  }
  throw new Error(`could not reconstruct the EIP-2612 domain of token ${token}; it does not support gasless approval`);
}

/** Whether `nonce` is still unused in Permit2's unordered nonce bitmap for `owner`. */
export async function isPermit2NonceFree(client: PublicClient, permit2: string, owner: string, nonce: bigint): Promise<boolean> {
  const word = await client.readContract({
    address: permit2 as Hex,
    abi: permit2Abi,
    functionName: "nonceBitmap",
    args: [owner as Hex, nonce >> 8n],
  });
  return (word & (1n << (nonce & 0xffn))) === 0n;
}

export const MAX_UINT256 = (1n << 256n) - 1n;
