/**
 * Sending calls to the pact contract: through a facilitator's `POST /pact/submit`, which pays the gas, or
 * directly from a wallet that pays its own.
 *
 * Nothing sent to the facilitator lets it act for anyone: a verdict carries the verifier's signature, a
 * relayed settle or meter close carries the seller's EIP-712 authorization, and `release` only ever pays the
 * buyer. The facilitator simulates each call and refuses one that would revert.
 */
import { attestationStruct, toBytes32, type VerdictAttestation } from "@aeacus/core";
import type { Account, Chain, Hex, PublicClient, Transport, WalletClient } from "viem";
import { aeacusPactAbi } from "./generated.ts";

export type PactSubmitRequest =
  | { function: "recordVerdict"; pactId: string; attestation: VerdictAttestation; signature: string }
  | { function: "settleBySig"; pactId: string; actual: string; deadline: number; signature: string }
  | {
      function: "closeMeterBySig";
      pactId: string;
      units: number;
      voucherSignature: string;
      deadline: number;
      signature: string;
    }
  | { function: "release"; pactId: string };

export type PactSubmitFunction = PactSubmitRequest["function"];
export const PACT_SUBMIT_FUNCTIONS: readonly PactSubmitFunction[] = ["recordVerdict", "settleBySig", "closeMeterBySig", "release"];

export interface PactSubmitOptions {
  facilitatorUrl: string;
  /** Sent as `Authorization: Bearer …` when the facilitator requires API keys. */
  apiKey?: string;
  /** CAIP-2 network, e.g. `eip155:99901`. */
  network: string;
  fetchImpl?: typeof fetch;
}

export interface PactSubmitResult {
  transaction: string;
  function: PactSubmitFunction;
}

/** The contract call a submit request stands for: function name and viem arguments. */
export function pactCallFor(req: PactSubmitRequest) {
  const id = toBytes32(req.pactId);
  switch (req.function) {
    case "recordVerdict":
      if (req.attestation.pactId.toLowerCase() !== req.pactId.toLowerCase()) throw new Error("attestation is for another pact");
      return { functionName: "recordVerdict" as const, args: [id, attestationStruct(req.attestation), req.signature as Hex] as const };
    case "settleBySig":
      return { functionName: "settleBySig" as const, args: [id, BigInt(req.actual), BigInt(req.deadline), req.signature as Hex] as const };
    case "closeMeterBySig":
      return {
        functionName: "closeMeterBySig" as const,
        args: [id, req.units, req.voucherSignature as Hex, BigInt(req.deadline), req.signature as Hex] as const,
      };
    case "release":
      return { functionName: "release" as const, args: [id] as const };
    default:
      throw new Error(`unsupported pact call ${(req as { function: string }).function}`);
  }
}

/** Asks a facilitator to send the call (it pays the gas). Returns the transaction hash once it landed. */
export async function submitPactCall(req: PactSubmitRequest, options: PactSubmitOptions): Promise<PactSubmitResult> {
  pactCallFor(req); // validate before sending
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const res = await doFetch(`${options.facilitatorUrl.replace(/\/+$/, "")}/pact/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
    },
    body: JSON.stringify({ network: options.network, ...req }),
  });
  const body = (await res.json().catch(() => ({}))) as { success?: boolean; transaction?: string; errorReason?: string };
  if (!res.ok || !body.success || !body.transaction) {
    throw new Error(`/pact/submit ${req.function} failed (HTTP ${res.status}): ${body.errorReason ?? "no transaction"}`);
  }
  return { transaction: body.transaction, function: req.function };
}

/** Sends the call from `wallet`, which pays the gas, and waits for it. Simulates first, so a revert never costs gas. */
export async function sendPactCall(
  wallet: WalletClient<Transport, Chain, Account>,
  publicClient: PublicClient,
  pactContract: string,
  req: PactSubmitRequest,
): Promise<{ txHash: Hex; blockNumber: bigint; timestamp: bigint }> {
  const call = pactCallFor(req);
  const { request } = await publicClient.simulateContract({
    address: pactContract as Hex,
    abi: aeacusPactAbi,
    account: wallet.account,
    ...call,
  } as Parameters<typeof publicClient.simulateContract>[0]);
  const txHash = await wallet.writeContract(request as Parameters<typeof wallet.writeContract>[0]);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new Error(`${req.function} transaction ${txHash} reverted`);
  const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
  return { txHash, blockNumber: receipt.blockNumber, timestamp: block.timestamp };
}
