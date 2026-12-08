/**
 * A seller endpoint protected by an Aeacus pact, paid in USDC on Elysium.
 *
 * A buyer that calls the route without paying gets `402 Payment Required` with the pact terms: the price,
 * the condition the delivery will be judged against, and the verifier. A buyer that pays gets the content
 * and a signed delivery receipt in `X-Aeacus-Delivery`.
 *
 * Replace `deliver()` with what you actually sell, and `condition()` with what "delivered correctly" means
 * for it.
 */
import express, { type Request, type Response } from "express";
import type { FacilitatorClient } from "@x402/core/server";
import {
  challengeHandler,
  createRefundSigner,
  pact,
  refundClaimHandler,
  resolveKmsSigner,
  resolveSellerConfig,
  runStartupChecks,
  sellerChain,
  watchAndSettle,
  type SellerConfig,
} from "@aeacus/seller";
import { settings } from "./settings.ts";

/** What "delivered correctly" means for one request. Frozen into the pact before the buyer pays. */
function condition(req: Request) {
  return {
    kind: "document.translation",
    lang: typeof req.query.to === "string" ? req.query.to : "es",
    minPages: 1,
  };
}

/** What you sell. This stand-in returns a fixed translation. */
function deliver(req: Request) {
  const targetLang = typeof req.query.to === "string" ? req.query.to : "es";
  const text = typeof req.query.text === "string" ? req.query.text : "Hello world";
  return { text, targetLang, translated: targetLang === "es" ? "Hola mundo" : `[${targetLang}] ${text}`, pages: 1 };
}

/** How long after payment an exact-refund buyer may be refunded: one day. The vault's window must be at least this. */
const REFUND_WINDOW_SECONDS = 86_400;

export function createApp(overrides?: Partial<SellerConfig>, facilitator?: FacilitatorClient): express.Express {
  const config = resolveSellerConfig(overrides);
  const app = express();
  app.use(express.json());

  // The verifier asks here whether a buyer with no receipt was served (publish this URL with
  // `aeacus seller-publish --challenge-url https://<your host>/aeacus/challenge`).
  app.post("/aeacus/challenge", challengeHandler(config.deliveryLedger));

  if (settings.mode === "exact-refund") {
    // A buyer's agent posts the verifier's signed DENY here and is refunded from your vault float. Your 402 terms
    // advertise it as SELLER_REFUND_URL. The refunder key can only call the vault's `refund` (`setRefundPolicy`).
    const refunderKey = process.env.REFUNDER_PRIVATE_KEY?.trim();
    if (!config.refundUrl || !refunderKey || !config.refundVault) {
      throw new Error("exact-refund needs SELLER_REFUND_URL, REFUNDER_PRIVATE_KEY and REFUND_VAULT_ADDRESS: without them a DENY is never refunded");
    }
    const refunder = createRefundSigner(refunderKey, config.refundVault);
    app.post(
      "/aeacus/refund",
      refundClaimHandler({
        chainId: config.chainId,
        pactContract: config.pactContract,
        refundVault: config.refundVault,
        sellerAddress: config.sellerAddress,
        verifierAddress: config.verifierAddress,
        chain: sellerChain({ chainId: config.chainId, rpcUrl: process.env.ELYSIUM_RPC_URL!, account: refunder.account }),
        onRefunded: (r) => console.log(`refunded pact ${r.pactId}: ${r.refundAmount} USDC (${r.txHash})`),
      }),
    );
  }

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, seller: config.sellerAddress, route: settings.route, mode: settings.mode, price: settings.price });
  });

  app.get(
    settings.route,
    pact(
      {
        mode: settings.mode,
        price: settings.price,
        asset: "USDC",
        condition,
        // Optional: below a minimum amount a purchase gets a receipt and no verdict (and so no refund), e.g.
        // verify: { minAmount: "0.10" },
        refundWindowSeconds: REFUND_WINDOW_SECONDS,
      },
      config,
      facilitator,
    ),
    (req: Request, res: Response) => {
      res.json(deliver(req));
    },
  );

  return app;
}

/**
 * Escrow only: you are paid when you settle an ALLOW before the pact's settle deadline; after it, the buyer can
 * take the whole escrow back. This settles every ALLOW on your pacts through the facilitator, signed by your payout
 * key (SELLER_ADDRESS), held in a KMS (KMS_ENDPOINT) or, for development, SELLER_PRIVATE_KEY.
 */
async function startSettling(): Promise<void> {
  const config = resolveSellerConfig();
  const signer = await resolveKmsSigner().toAccount();
  if (signer.address.toLowerCase() !== config.sellerAddress.toLowerCase()) {
    throw new Error(`the payout key is ${signer.address}, not SELLER_ADDRESS ${config.sellerAddress}: it could not settle your pacts`);
  }
  watchAndSettle({
    chainId: config.chainId,
    pactContract: config.pactContract,
    sellerAddress: config.sellerAddress,
    facilitator: { facilitatorUrl: config.facilitatorUrl, signer, ...(config.facilitatorApiKey ? { apiKey: config.facilitatorApiKey } : {}) },
    onSettled: (r) => console.log(`settled pact ${r.pactId}: ${r.amount} USDC (${r.txHash})`),
    onError: (pactId, err) => console.error(`could not settle pact ${pactId}: ${err.message}`),
  });
}

const port = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 4000;
const isMain = Boolean(process.argv[1]) && /index\.(ts|js)$/.test(process.argv[1]!);

if (process.env.NODE_ENV !== "test" && isMain) {
  let app: express.Express;
  try {
    app = createApp();
  } catch (err) {
    // Missing configuration is the usual first-run failure; say which file fixes it.
    console.error(`Could not start: ${err instanceof Error ? err.message : String(err)}`);
    console.error("Copy .env.example to .env, fill it in, and start with: node --env-file=.env src/index.ts");
    process.exit(1);
  }
  // Refuse to take payments on a chain, token, contract or verifier that does not match the configuration.
  runStartupChecks(settings.mode === "exact-refund" ? { exactRefundWindowSeconds: REFUND_WINDOW_SECONDS } : {})
    .then(async () => {
      if (settings.mode === "escrow") await startSettling();
      app.listen(port, () => {
        console.log(`Selling ${settings.route} for ${settings.price} USDC (${settings.mode}) on http://localhost:${port}`);
      });
    })
    .catch((err: unknown) => {
      console.error(`Not starting: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
