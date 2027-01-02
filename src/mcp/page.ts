import { LIMITS } from "./navigator.js";

/**
 * The script this server reads a page with. It is fixed: nothing a tool
 * caller writes is part of it, and no tool takes a script. (With Chromium the
 * driver registers one more fixed script, which only notes the origins of the
 * WebSockets a page opens; see `NOTE_SOCKETS` in `agent-browser.ts`.)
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
 * It cuts at the limits in `LIMITS` itself, so the whole of a very large page
 * never crosses over, and says what it cut: a length is measured before the
 * cut, not guessed from what is left. The address and the title come from the
 * same document as the text. The answer is a JSON string.
 */
export const READ_PAGE = `(() => {
  const rendered = (element) => element !== null && element.getClientRects().length > 0;
  const squeeze = (value) => String(value || "").replace(/\\s+/g, " ").trim();
  const body = document.body;
  const text = rendered(body) ? String(body.innerText || "").trim() : "";
  const links = [];
  let linksCut = false;
  for (const anchor of document.querySelectorAll("a[href]")) {
    if (!rendered(anchor) || !/^https?:$/.test(anchor.protocol)) continue;
    if (links.length >= ${LIMITS.links}) { linksCut = true; break; }
    const label = squeeze(anchor.innerText || anchor.getAttribute("aria-label"));
    links.push({ text: label.slice(0, ${LIMITS.linkTextChars}), cut: label.length > ${LIMITS.linkTextChars}, url: String(anchor.href) });
  }
  return JSON.stringify({ url: String(location.href), title: String(document.title), text: text.slice(0, ${LIMITS.textChars}), textCut: text.length > ${LIMITS.textChars}, links, linksCut });
})()`;

export interface PageContent {
  /** The address of the document the script ran in. */
  url: string;
  title: string;
  text: string;
  textCut: boolean;
  links: Array<{ text: string; url: string; cut: boolean }>;
  linksCut: boolean;
}

/**
 * Reads the script's answer. The script runs where the page's own code runs,
 * so the answer is checked like anything else a page says: an answer that is
 * not an object is an empty page, a field of the wrong type is left empty, and
 * nothing in it is an error.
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
  const content: PageContent = { url: "", title: "", text: "", textCut: false, links: [], linksCut: false };
  if (typeof value !== "object" || value === null) return content;
  const said = value as Record<string, unknown>;
  if (typeof said.url === "string") content.url = said.url;
  if (typeof said.title === "string") content.title = said.title;
  if (typeof said.text === "string") content.text = said.text;
  content.textCut = said.textCut === true;
  content.linksCut = said.linksCut === true;
  if (Array.isArray(said.links)) {
    for (const link of said.links as unknown[]) {
      if (typeof link !== "object" || link === null) continue;
      const { text: label, url, cut } = link as Record<string, unknown>;
      if (typeof label === "string" && typeof url === "string") content.links.push({ text: label, url, cut: cut === true });
    }
  }
  return content;
}

/** The same address without its fragment: what a request for the document names. */
export function withoutFragment(url: string): string {
  const at = url.indexOf("#");
  return at < 0 ? url : url.slice(0, at);
}
