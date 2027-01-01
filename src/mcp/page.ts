import { LIMITS } from "./navigator.js";

/**
 * The one script this server runs in a page. It is fixed: nothing a tool
 * caller writes is part of it, and no tool takes a script.
 *
 * Both drivers send it, so "visible text" and "a link" mean the same thing in
 * Chromium and in Camoufox:
 *
 * - The text is what the body renders. A body that is not rendered has none,
 *   whatever its markup holds.
 * - The links are the rendered `a[href]` elements with an http or https
 *   address, in the order the document has them, each address resolved by the
 *   browser against the page and its `<base>`.
 *
 * It sends one item more than each limit in `LIMITS` and no further, so
 * `Navigator` can see that something was cut without the whole of a very large
 * page crossing over. The answer is a JSON string.
 */
export const READ_PAGE = `(() => {
  const rendered = (element) => element !== null && element.getClientRects().length > 0;
  const squeeze = (value) => String(value || "").replace(/\\s+/g, " ").trim();
  const body = document.body;
  const text = rendered(body) ? String(body.innerText || "").trim().slice(0, ${LIMITS.textChars + 1}) : "";
  const links = [];
  for (const anchor of document.querySelectorAll("a[href]")) {
    if (links.length > ${LIMITS.links}) break;
    if (!rendered(anchor) || !/^https?:$/.test(anchor.protocol)) continue;
    links.push({ text: squeeze(anchor.innerText || anchor.getAttribute("aria-label")).slice(0, ${LIMITS.linkTextChars + 1}), url: String(anchor.href) });
  }
  return JSON.stringify({ text, links });
})()`;

export interface PageContent {
  text: string;
  links: Array<{ text: string; url: string }>;
}

/**
 * Reads the script's answer. The script runs where the page's own code runs,
 * so the answer is checked like anything else a page says: the wrong shape is
 * an empty page, never an error and never something other than strings.
 */
export function parsePageContent(answer: unknown): PageContent {
  let value: unknown = answer;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      value = undefined;
    }
  }
  const content: PageContent = { text: "", links: [] };
  if (typeof value !== "object" || value === null) return content;
  const { text, links } = value as { text?: unknown; links?: unknown };
  if (typeof text === "string") content.text = text;
  if (Array.isArray(links)) {
    for (const link of links as unknown[]) {
      if (typeof link !== "object" || link === null) continue;
      const { text: label, url } = link as { text?: unknown; url?: unknown };
      if (typeof label === "string" && typeof url === "string") content.links.push({ text: label, url });
    }
  }
  return content;
}
