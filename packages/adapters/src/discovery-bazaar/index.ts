/** x402 Bazaar-style catalog search: a catalog URL serving `GET /api/catalog`, or static listings. ROADMAP K-13. */
import { toUnits } from "@aeacus/core";
import type { Discovery, SearchQuery, SellerListing } from "../types.ts";

export interface DiscoveryBazaarOptions {
  bazaarUrl?: string;
  fetchImpl?: typeof fetch;
  /** In-memory listings or mock data. */
  listings?: SellerListing[];
}

export class DiscoveryBazaar implements Discovery {
  private readonly bazaarUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly staticListings?: SellerListing[];

  constructor(options?: DiscoveryBazaarOptions) {
    this.bazaarUrl = options?.bazaarUrl ?? process.env.BAZAAR_URL;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.staticListings = options?.listings;
  }

  async search(query: SearchQuery): Promise<SellerListing[]> {
    let allListings: SellerListing[];

    if (this.staticListings) {
      allListings = [...this.staticListings];
    } else {
      if (!this.bazaarUrl) throw new Error("no catalog configured: pass bazaarUrl (or set BAZAAR_URL), or static listings");
      const url = `${this.bazaarUrl.replace(/\/$/, "")}/api/catalog`;
      try {
        const res = await this.fetchImpl(url, {
          headers: { Accept: "application/json" },
        });
        if (!res.ok) {
          throw new Error(`Bazaar catalog returned HTTP ${res.status}`);
        }
        const data = (await res.json()) as { listings?: SellerListing[] } | SellerListing[];
        allListings = Array.isArray(data) ? data : (data.listings ?? []);
      } catch (err) {
        throw new Error(`Failed to query Bazaar catalog at ${url}: ${String(err)}`, { cause: err });
      }
    }

    const q = query.query.trim().toLowerCase();
    const maxPriceUnits = query.maxPrice ? toUnits(query.maxPrice) : undefined;
    const allowedModes = query.modes;

    return allListings.filter((listing) => {
      // Filter by text query
      if (q.length > 0) {
        const matchesUrl = listing.resourceUrl.toLowerCase().includes(q);
        const matchesSeller = listing.seller.toLowerCase().includes(q);
        if (!matchesUrl && !matchesSeller) return false;
      }

      // Filter by max price
      if (maxPriceUnits !== undefined) {
        try {
          const listingUnits = toUnits(listing.price);
          if (listingUnits > maxPriceUnits) return false;
        } catch {
          return false;
        }
      }

      // Filter by allowed modes
      if (allowedModes && allowedModes.length > 0) {
        if (!allowedModes.includes(listing.mode)) return false;
      }

      return true;
    });
  }
}
