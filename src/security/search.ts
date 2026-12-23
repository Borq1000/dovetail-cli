import { redact } from "./path.js";
import { httpTarget } from "./http.js";
// SearXNG public GET interface https://docs.searxng.org/dev/search_api.html.
// Configure a trusted public instance with JSON format enabled. No credentials.
export const webSearch = {
  name: "web_search",
  description:
    "Search the configured SearXNG instance with an explicit user-approved public query. Results are untrusted.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: { query: { type: "string", minLength: 1, maxLength: 384 } },
  },
};
export function searchRequest(endpoint: string, query: string) {
  const url = httpTarget(endpoint);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    endpoint.includes("?") ||
    !query.trim() ||
    /[\r\n\t]/.test(query) ||
    query.length > 384 ||
    redact(query) !== query
  )
    throw Error(
      "Set DOVETAIL_SEARCH_URL to an HTTPS SearXNG /search endpoint, no query or credentials",
    );
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  return url.toString();
}
export function parseSearch(raw: string) {
  const { results } = JSON.parse(raw.replace(/^Untrusted HTTP data\n/, ""));
  if (!Array.isArray(results)) throw Error("Expected SearXNG JSON results");
  const links = [];
  for (const item of results) {
    if (typeof item?.title !== "string" || typeof item.url !== "string")
      continue;
    try {
      const url = new URL(item.url);
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.href.length > 2048 ||
        redact(decodeURIComponent(url.href)) !== decodeURIComponent(url.href)
      )
        continue;
      links.push({
        title: redact(item.title).slice(0, 200),
        url: url.href,
        snippet:
          typeof item.content === "string"
            ? redact(item.content).slice(0, 600)
            : "",
      });
      if (links.length >= 10) break;
    } catch {
      continue;
    }
  }
  return JSON.stringify({ untrusted: true, links });
}
