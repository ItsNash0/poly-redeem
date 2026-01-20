/**
 * Minimal wrapper around Polymarket Data API.
 * Docs: https://docs.polymarket.com/api-reference/core/get-current-positions-for-a-user
 */

export async function getRedeemablePositions({
  dataApiUrl,
  userAddress,
  sizeThreshold = 1,
  limit = 100,
  sortBy = "TOKENS",
  sortDirection = "DESC",
}) {
  const positions = [];
  let offset = 0;

  while (true) {
    const url = new URL("/positions", dataApiUrl);
    url.searchParams.set("user", userAddress);
    url.searchParams.set("redeemable", "true");
    url.searchParams.set("sizeThreshold", String(sizeThreshold));
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("offset", String(offset));
    url.searchParams.set("sortBy", String(sortBy));
    url.searchParams.set("sortDirection", String(sortDirection));

    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Data API error ${res.status} ${res.statusText} from ${url}: ${body}`
      );
    }

    const page = await res.json();
    if (!Array.isArray(page)) {
      throw new Error(`Unexpected Data API response from ${url}`);
    }

    positions.push(...page);

    if (page.length < limit) break;
    offset += limit;
  }

  return positions;
}
