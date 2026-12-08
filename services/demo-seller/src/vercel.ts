/** Vercel Function entrypoint for the demo seller. Bundled by `scripts/build-vercel.mjs`. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createDemoSeller } from "./app.ts";

type Listener = (req: IncomingMessage, res: ServerResponse) => void;

// One app per function instance, so the delivery ledger lives as long as the instance does. A cold
// start forgets it; a challenge for a forgotten pact answers 404, which is no verdict (ADR-025).
let listener: Listener | undefined;

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  listener ??= getRequestListener(createDemoSeller().fetch) as Listener;
  listener(req, res);
}
