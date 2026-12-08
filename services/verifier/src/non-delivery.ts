/**
 * Non-delivery challenge to the pact's own seller. ROADMAP V-07, ADR-020.
 *
 * Only an answer from the seller can justify a non-delivery DENY: a `2xx` saying
 * `{"delivered": false}` for this pact is "deny" (ADR-025). No endpoint, no answer, a non-`2xx`, an
 * unreadable body, or a `2xx` that says neither (an `{}` from a misrouted URL) is "unanswered", which
 * means no verdict; a caller-caused failure must never look like a seller admitting it didn't deliver.
 * The endpoint comes from the seller's own entry in the `AeacusSellerRegistry` (`setChallengeUrl`, which
 * only the seller can call), never from the environment for all sellers or from the verdict request.
 */

/**
 * A published value as a challenge URL: https, no credentials, a host name rather than a bare address or
 * `localhost`. Anything else is no endpoint, so the verifier never probes its own network on a seller's
 * say-so. The registry bounds the URL to 512 bytes.
 */
export function challengeUrlFromValue(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  if (!host.includes(".")) return null;
  return url.toString();
}

export interface NonDeliveryChallengeOptions {
  /** The pact's own seller's challenge endpoint, from a source the requester can't edit. */
  sellerWebhookUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface NonDeliveryChallengeResult {
  status: "delivered" | "deny" | "unanswered";
  deliveryReceipt?: string;
  reason?: string;
}

export async function challengeNonDelivery(
  pactId: string,
  options?: NonDeliveryChallengeOptions,
): Promise<NonDeliveryChallengeResult> {
  const webhookUrl = options?.sellerWebhookUrl;
  if (!webhookUrl) {
    return { status: "unanswered", reason: "no_seller_endpoint" };
  }

  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 5000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await doFetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pactId,
        type: "non_delivery_challenge",
        timestamp: new Date().toISOString(),
      }),
      signal: controller.signal,
      // A redirect is not an answer, and following one would let a seller aim the verifier elsewhere.
      redirect: "manual",
    });

    clearTimeout(timer);

    if (!res.ok) {
      return { status: "unanswered", reason: `seller_responded_http_${res.status}` };
    }

    interface ChallengeResponse {
      pactId?: unknown;
      deliveryReceipt?: string;
      delivered?: unknown;
    }

    let data: ChallengeResponse;
    try {
      data = (await res.json()) as ChallengeResponse;
    } catch {
      return { status: "unanswered", reason: "seller_answer_unreadable" };
    }
    if (typeof data !== "object" || data === null) {
      return { status: "unanswered", reason: "seller_answer_unreadable" };
    }
    // An answer about another pact is no answer about this one.
    if (data.pactId !== undefined && String(data.pactId).toLowerCase() !== pactId.toLowerCase()) {
      return { status: "unanswered", reason: "seller_answered_for_another_pact" };
    }
    if (typeof data.deliveryReceipt === "string" && data.deliveryReceipt.includes("sha256=") && data.deliveryReceipt.includes("sig=")) {
      return {
        status: "delivered",
        deliveryReceipt: data.deliveryReceipt,
      };
    }

    if (data.delivered === false) {
      return { status: "deny", reason: "seller_says_it_did_not_deliver" };
    }
    return { status: "unanswered", reason: "seller_answer_says_neither" };
  } catch (err) {
    clearTimeout(timer);
    return { status: "unanswered", reason: `challenge_timeout_or_error: ${String(err)}` };
  }
}
