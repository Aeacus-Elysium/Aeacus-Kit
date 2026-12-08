/** Fetches a certificate (pending | anchored) and verifies it offline. ROADMAP K-08. */
import { CertificateSchema, verifyProof, type Certificate } from "@aeacus/core";
import type { AeacusConfig } from "./client.ts";

export interface CertificateOptions {
  certificateData?: Certificate;
  fetchImpl?: typeof fetch;
}

export async function getCertificate(
  config: AeacusConfig,
  pactId: string,
  options?: CertificateOptions,
): Promise<Certificate> {
  let cert: Certificate;

  if (options?.certificateData) {
    cert = options.certificateData;
  } else {
    const doFetch = options?.fetchImpl ?? config.fetchImpl ?? globalThis.fetch;
    const env = typeof process === "undefined" ? undefined : process.env.CERTIFICATE_URL;
    const configured = config.certificateUrl || env;
    if (!configured) throw new Error("no certificate service configured: set certificateUrl (or CERTIFICATE_URL)");
    const base = configured.replace(/\/$/, "");
    const res = await doFetch(`${base}/api/certificates/${pactId}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch certificate for pact ${pactId}: HTTP ${res.status}`);
    }
    cert = (await res.json()) as Certificate;
  }

  const parsed = CertificateSchema.parse(cert);

  if (parsed.status === "anchored") {
    if (!parsed.proof || !parsed.root) {
      throw new Error("Anchored certificate missing proof or root");
    }
    const isValid = verifyProof(parsed.leaf, parsed.proof, parsed.root);
    if (!isValid) {
      throw new Error("Certificate Merkle proof verification failed");
    }
  }

  return parsed;
}
