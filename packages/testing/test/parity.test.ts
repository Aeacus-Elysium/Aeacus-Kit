/**
 * The TypeScript hashing in `@aeacus/core` against the compiled contracts: every id, digest, leaf and Permit2
 * signature computed off-chain must equal what the contract computes on-chain.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildTree,
  conditionHash,
  deliveryMessage,
  openPermitTypedData,
  pactId,
  payPermitTypedData,
  permit2NonceForPact,
  receiptLeaf,
  settleTypedData,
  SILENCE_CODE,
  toBytes32,
  usageMessage,
  verdictMessage,
  verdictTypedData,
  type OpenParams,
  type PayParams,
} from "@aeacus/core";
import { aeacusPactAbi, aeacusReceiptAnchorAbi, readPact, PactState, ZERO_ADDRESS } from "@aeacus/contracts-client";
import { createDevchain, type Devchain } from "../src/devchain.ts";

let chain: Devchain;
beforeAll(async () => {
  chain = await createDevchain();
}, 60_000);
afterAll(async () => chain?.close());

const read = <T>(functionName: string, args: readonly unknown[], address?: Hex, abi: readonly unknown[] = aeacusPactAbi) =>
  chain.publicClient.readContract({ address: address ?? chain.addresses.pactContract, abi, functionName, args } as never) as Promise<T>;

describe("TS ⇄ Solidity parity", () => {
  const cond = conditionHash({ kind: "document.translation", lang: "pt" });
  const A = "0x1111111111111111111111111111111111111111" as Hex;
  const B = "0x2222222222222222222222222222222222222222" as Hex;

  it("pactId", async () => {
    const onChain = await read<Hex>("pactIdFor", [A, B, 42n, toBytes32(cond)]);
    expect(onChain.slice(2)).toBe(pactId({ chainId: chain.chainId, pactContract: chain.addresses.pactContract, buyer: A, seller: B, nonce: 42n, conditionHash: cond }));
  });

  it("verdict, usage and delivery digests", async () => {
    const d = { chainId: chain.chainId, pactContract: chain.addresses.pactContract };
    const a = { pactId: "1".repeat(64), conditionHash: cond, envelopeHash: "3".repeat(64), verdict: "DENY" as const, amount: "123", issuedAt: 1_800_000_000 };
    const onChain = await read<Hex>("verdictDigest", [{ pactId: toBytes32(a.pactId), conditionHash: toBytes32(cond), envelopeHash: toBytes32(a.envelopeHash), verdict: 2, amount: 123n, issuedAt: 1_800_000_000n }]);
    expect(onChain).toBe(verdictMessage(d, a));
    expect(await read<Hex>("usageDigest", [toBytes32(a.pactId), 77])).toBe(usageMessage(d, { pactId: a.pactId, units: 77 }));
    expect(await read<Hex>("deliveryDigest", [toBytes32(a.pactId), toBytes32(cond)])).toBe(deliveryMessage(d, a.pactId, cond));
  });

  it("receipt leaves and Merkle roots", async () => {
    const input = { pactId: "4".repeat(64), transition: "released" as const, toSeller: 0n, toBuyer: 5_000_000n, envelopeHash: "5".repeat(64), timestamp: 1_800_000_123 };
    const onChain = await read<Hex>("receiptLeaf", [toBytes32(input.pactId), 3, 0n, 5_000_000n, toBytes32(input.envelopeHash), 1_800_000_123n], chain.addresses.receiptAnchor, aeacusReceiptAnchorAbi);
    expect(onChain.slice(2)).toBe(receiptLeaf(input));

    const leaves = [1, 2, 3, 4, 5].map((n) => receiptLeaf({ ...input, toBuyer: BigInt(n) }));
    const tree = buildTree(leaves);
    for (const leaf of leaves) {
      const root = await read<Hex>("computeRoot", [toBytes32(leaf), tree.proofs.get(leaf)!.map(toBytes32)], chain.addresses.receiptAnchor, aeacusReceiptAnchorAbi);
      expect(root.slice(2)).toBe(tree.root);
    }
  });

  it("a Permit2 escrow open and a signed settle, signed in TS, execute on-chain", async () => {
    const buyer = await chain.newAccount("10");
    const seller = await chain.newAccount();
    const relayer = await chain.newAccount();
    const wallet = chain.walletFor(relayer.account);
    // The pact contract pulls through Permit2: the buyer approves Permit2 once.
    await chain.walletFor(buyer.account).writeContract({
      address: chain.addresses.usdc,
      abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] }],
      functionName: "approve",
      args: [chain.addresses.permit2, 2n ** 256n - 1n],
    });

    const now = await chain.now();
    const params: OpenParams = {
      buyer: buyer.account.address,
      seller: seller.account.address,
      cap: 2_000_000n,
      nonce: 1n,
      conditionHash: toBytes32(cond),
      unitPrice: 0n,
      meterKey: ZERO_ADDRESS,
      silence: SILENCE_CODE.refund,
      verdictDeadline: BigInt(now + 600),
      settleDeadline: BigInt(now + 3600),
    };
    const id = pactId({ chainId: chain.chainId, pactContract: chain.addresses.pactContract, buyer: params.buyer, seller: params.seller, nonce: 1n, conditionHash: cond });
    const ctx = { chainId: chain.chainId, permit2: chain.addresses.permit2, token: chain.addresses.usdc, pactContract: chain.addresses.pactContract, nonce: permit2NonceForPact(id), deadline: BigInt(now + 300) };
    const signature = await buyer.account.signTypedData(openPermitTypedData(ctx, params));
    const hash = await wallet.writeContract({ address: chain.addresses.pactContract, abi: aeacusPactAbi, functionName: "openWithPermit2", args: [params, ctx.nonce, ctx.deadline, signature] });
    expect((await chain.publicClient.waitForTransactionReceipt({ hash })).status).toBe("success");
    const opened = await readPact(chain.publicClient, chain.addresses.pactContract, id);
    expect(opened).toMatchObject({ state: PactState.Funded, cap: 2_000_000n });
    expect(getAddress(opened!.verifier)).toBe(chain.verifier);

    // Verdict signed in TS with the devchain's verifier key, recorded by anyone.
    const d = { chainId: chain.chainId, pactContract: chain.addresses.pactContract };
    const attestation = { pactId: id, conditionHash: cond, envelopeHash: "6".repeat(64), verdict: "ALLOW" as const, amount: "1500000", issuedAt: await chain.now() };
    const vsig = await privateKeyToAccount(chain.verifierKey).signTypedData(verdictTypedData(d, attestation));
    await chain.publicClient.waitForTransactionReceipt({
      hash: await wallet.writeContract({
        address: chain.addresses.pactContract, abi: aeacusPactAbi, functionName: "recordVerdict",
        args: [toBytes32(id), { pactId: toBytes32(id), conditionHash: toBytes32(cond), envelopeHash: toBytes32(attestation.envelopeHash), verdict: 1, amount: 1_500_000n, issuedAt: BigInt(attestation.issuedAt) }, vsig],
      }),
    });
    expect((await readPact(chain.publicClient, chain.addresses.pactContract, id))!.state).toBe(PactState.Allowed);

    // The seller's settle authorization, signed in TS, relayed by anyone.
    const deadline = BigInt((await chain.now()) + 300);
    const ssig = await seller.account.signTypedData(settleTypedData(d, id, 1_000_000n, deadline));
    await chain.publicClient.waitForTransactionReceipt({
      hash: await wallet.writeContract({ address: chain.addresses.pactContract, abi: aeacusPactAbi, functionName: "settleBySig", args: [toBytes32(id), 1_000_000n, deadline, ssig] }),
    });
    expect(await chain.usdcBalance(seller.account.address)).toBe(1_000_000n);
    expect(await chain.usdcBalance(buyer.account.address)).toBe(9_000_000n);
    expect((await readPact(chain.publicClient, chain.addresses.pactContract, id))!.state).toBe(PactState.Settled);
  }, 30_000);

  it("a Permit2 exact payment, signed in TS, executes on-chain", async () => {
    const buyer = await chain.newAccount("3");
    const seller = await chain.newAccount();
    const relayer = await chain.newAccount();
    await chain.walletFor(buyer.account).writeContract({
      address: chain.addresses.usdc,
      abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] }],
      functionName: "approve",
      args: [chain.addresses.permit2, 2n ** 256n - 1n],
    });
    const params: PayParams = { buyer: buyer.account.address, seller: seller.account.address, amount: 1_250_000n, nonce: 9n, conditionHash: toBytes32(cond) };
    const id = pactId({ chainId: chain.chainId, pactContract: chain.addresses.pactContract, buyer: params.buyer, seller: params.seller, nonce: 9n, conditionHash: cond });
    const ctx = { chainId: chain.chainId, permit2: chain.addresses.permit2, token: chain.addresses.usdc, pactContract: chain.addresses.pactContract, nonce: permit2NonceForPact(id), deadline: BigInt((await chain.now()) + 300) };
    const signature = await buyer.account.signTypedData(payPermitTypedData(ctx, params));
    const hash = await chain.walletFor(relayer.account).writeContract({ address: chain.addresses.pactContract, abi: aeacusPactAbi, functionName: "payWithPermit2", args: [params, ctx.nonce, ctx.deadline, signature] });
    expect((await chain.publicClient.waitForTransactionReceipt({ hash })).status).toBe("success");
    expect(await chain.usdcBalance(seller.account.address)).toBe(1_250_000n);
    expect((await readPact(chain.publicClient, chain.addresses.pactContract, id))).toMatchObject({ state: PactState.Paid, paidToSeller: 1_250_000n });
  }, 30_000);
});
