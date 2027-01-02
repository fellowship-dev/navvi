import type { PageFacts } from "./driver.js";
import { LIMITS } from "./navigator.js";

/** An answer longer than this is not parsed. It has room for the text and every field at their limits with each character escaped. Addresses and the title have no limit of their own: when they would go over, the script leaves out the links and `page`, so the text is never lost to them. */
const ANSWER_CHARS = 8_000_000;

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
 *   whatever its markup holds. An element is rendered when it or its content
 *   has a box.
 * - The links are the rendered `a[href]` elements with an http or https
 *   address, in the order the document has them, each address resolved by the
 *   browser against the page and its `<base>`.
 * - `page` is what the document says about itself (see `PageFacts`): its tags
 *   in document order, a duplicate included, and its rendered headings. These
 *   are attributes and text already in the document: nothing is requested.
 *
 * It cuts at the limits in `LIMITS` itself, so the whole of a very large page
 * never crosses over, and says what it cut: a length is measured before the
 * cut, not guessed from what is left. Of `page` it sends one item and one
 * character more than the limit, and `parsePageContent` does the cut. The
 * address and the title come from the same document as the text. The answer is
 * a JSON string.
 */
export const READ_PAGE = `(() => {
  const rendered = (element) => {
    if (element === null || element.getClientRects().length > 0) return element !== null;
    // An element with display: contents has no box, and its content may have some.
    const content = document.createRange();
    content.selectNodeContents(element);
    return content.getClientRects().length > 0;
  };
  const squeeze = (value) => String(value || "").replace(/\\s+/g, " ").trim();
  const body = document.body;
  const text = rendered(body) ? String(body.innerText || "").trim() : "";
  // A cut never falls inside a character that takes two places.
  const held = text.length > ${LIMITS.heldChars} && /[\\uD800-\\uDBFF]/.test(text.charAt(${LIMITS.heldChars} - 1)) ? ${LIMITS.heldChars} - 1 : ${LIMITS.heldChars};
  const links = [];
  let linksCut = false;
  for (const anchor of document.querySelectorAll("a[href]")) {
    if (!rendered(anchor) || !/^https?:$/.test(anchor.protocol)) continue;
    if (links.length >= ${LIMITS.links}) { linksCut = true; break; }
    const label = squeeze(anchor.innerText || anchor.getAttribute("aria-label"));
    links.push({ text: label.slice(0, ${LIMITS.linkTextChars}), cut: label.length > ${LIMITS.linkTextChars}, url: String(anchor.href) });
  }
  const upTo = (list, limit) => Array.from(list).slice(0, limit + 1);
  const attribute = (element, name) => squeeze(element.getAttribute(name)).slice(0, ${LIMITS.tagChars} + 1);
  const stated = (selector, name) => upTo(Array.from(document.querySelectorAll(selector)).map((tag) => attribute(tag, name)).filter(Boolean), ${LIMITS.tags});
  const address = (element) => {
    // As written: the parser trims it, and a space inside it is part of the address.
    const href = String(element.getAttribute("href") || "");
    let resolved = href.trim();
    try { if (resolved) resolved = new URL(href, document.baseURI).href; } catch {}
    return resolved.slice(0, ${LIMITS.tagChars} + 1);
  };
  let page = null;
  try {
    const headings = [];
    for (const heading of document.querySelectorAll("h1, h2, h3")) {
      if (headings.length > ${LIMITS.headings}) break;
      const said = rendered(heading) ? squeeze(heading.innerText) : "";
      if (said) headings.push({ level: Number(heading.localName.slice(1)), text: said.slice(0, ${LIMITS.headingChars} + 1) });
    }
    page = {
      language: attribute(document.documentElement, "lang"),
      canonical: upTo(Array.from(document.querySelectorAll('link[rel~="canonical" i]')).map(address).filter(Boolean), ${LIMITS.tags}),
      robotsTag: stated('meta[name="robots" i]', "content"),
      alternates: upTo(Array.from(document.querySelectorAll('link[rel~="alternate" i][hreflang]')).map((tag) => ({ language: attribute(tag, "hreflang"), url: address(tag) })).filter((tag) => tag.language && tag.url), ${LIMITS.tags}),
      headings,
      words: (text.match(/\\S+/g) || []).length,
    };
  } catch {}
  const answer = { url: String(location.href), title: String(document.title), text: text.slice(0, held), textCut: text.length > held, links, linksCut, page };
  const whole = JSON.stringify(answer);
  return whole.length <= ${ANSWER_CHARS} ? whole : JSON.stringify({ ...answer, title: answer.title.slice(0, ${LIMITS.tagChars}), links: [], linksCut: true, page: null });
})()`;

export interface PageContent {
  /** The address of the document the script ran in. */
  url: string;
  title: string;
  text: string;
  textCut: boolean;
  links: Array<{ text: string; url: string; cut: boolean }>;
  linksCut: boolean;
  /** Undefined when the script could not read it. */
  page?: PageFacts;
}

/**
 * The script's `page`, checked field by field. What is not of the right type,
 * or is empty, is left out as if the page had not stated it; what is over a
 * limit is cut, and `cut` says so.
 */
function parsePageFacts(value: unknown): PageFacts | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const said = value as Record<string, unknown>;
  const cut: string[] = [];
  const shorten = (value: unknown, limit: number, what: string): string | undefined => {
    if (typeof value !== "string" || value.trim() === "") return undefined;
    if (value.length > limit) cut.push(`${what} was cut at ${limit} characters`);
    return value.slice(0, limit);
  };
  /** The valid items up to the limit; undefined when there is none. */
  const list = <T>(value: unknown, limit: number, what: string, item: (value: unknown) => T | undefined): T[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    if (value.length > limit) cut.push(`${what} were cut at ${limit}`);
    const items = value.slice(0, limit).flatMap((one) => item(one) ?? []) as T[];
    return items.length > 0 ? items : undefined;
  };
  const fields = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

  const language = shorten(said.language, LIMITS.tagChars, "the language");
  const canonical = list(said.canonical, LIMITS.tags, "the canonical addresses", (one) => shorten(one, LIMITS.tagChars, "a canonical address"));
  const robotsTag = list(said.robotsTag, LIMITS.tags, "the robots tags", (one) => shorten(one, LIMITS.tagChars, "a robots tag"));
  const alternates = list(said.alternates, LIMITS.tags, "the alternates", (one) => {
    const code = shorten(fields(one).language, LIMITS.tagChars, "an alternate's language");
    const url = shorten(fields(one).url, LIMITS.tagChars, "an alternate's address");
    return code !== undefined && url !== undefined ? { language: code, url } : undefined;
  });
  const headings = list<NonNullable<PageFacts["headings"]>[number]>(said.headings, LIMITS.headings, "the headings", (one) => {
    const { level } = fields(one);
    const text = shorten(fields(one).text, LIMITS.headingChars, "a heading's text");
    return text !== undefined && (level === 1 || level === 2 || level === 3) ? { level, text } : undefined;
  });
  const words = Number.isSafeInteger(said.words) && (said.words as number) >= 0 ? (said.words as number) : undefined;
  return { language, canonical, robotsTag, alternates, headings, words, cut: cut.length > 0 ? [...new Set(cut)] : undefined };
}

/** Kept free of `LIMITS.pageChars` for the word count, the names of the fields and what `cut` says. */
const PAGE_RESERVED_CHARS = 1_500;

/**
 * Adds the `X-Robots-Tag` header of the response the page was read from, and
 * holds the whole to `LIMITS.pageChars`. `header` is its value, undefined when
 * that response had none, and null when the browser did not say: then the
 * result says "unknown", because an absent field means there was none.
 *
 * The fields are filled in a fixed order, each up to the first value that does
 * not fit. The header is first: at its limit it fits, so its value or its
 * "unknown" is never left out. The word count stays.
 */
export function withRobotsHeader(page: PageFacts | undefined, header: string | undefined | null): { page?: PageFacts } {
  if (page === undefined) return {};
  const cut = [...(page.cut ?? [])];
  // A header sent more than once arrives as one value, joined with a line break or a comma.
  const value = header === null ? "unknown" : (header ?? "").split("\n").map((part) => part.trim()).filter(Boolean).join(", ");
  if (value.length > LIMITS.tagChars) cut.push(`the robots header was cut at ${LIMITS.tagChars} characters`);

  let left = LIMITS.pageChars - PAGE_RESERVED_CHARS;
  const fit = <T>(values: T[] | undefined, what: string): T[] | undefined => {
    if (values === undefined) return undefined;
    const over = values.findIndex((one) => (left -= JSON.stringify(one).length + 1) < 0);
    if (over < 0) return values;
    // What did not fit takes no room from the next field.
    left += JSON.stringify(values[over]).length + 1;
    cut.push(`${what}${over > 0 ? ` after the first ${over}` : ""}: left out, because page is held to ${LIMITS.pageChars} characters`);
    return over > 0 ? values.slice(0, over) : undefined;
  };
  const robotsHeader = fit(value === "" ? undefined : [value.slice(0, LIMITS.tagChars)], "the robots header")?.[0];
  const language = fit(page.language === undefined ? undefined : [page.language], "the language")?.[0];
  const canonical = fit(page.canonical, "the canonical addresses");
  const robotsTag = fit(page.robotsTag, "the robots tags");
  const headings = fit(page.headings, "the headings");
  const alternates = fit(page.alternates, "the alternates");
  return { page: { language, canonical, robotsTag, robotsHeader, headings, alternates, words: page.words, cut: cut.length > 0 ? cut : undefined } };
}

/**
 * Reads the script's answer. The script runs where the page's own code runs,
 * so the answer is checked like anything else a page says: an answer that is
 * not the JSON string of an object, or is far too long, is an empty page, a field of the wrong
 * type is left empty, and nothing in it is an error.
 */
export function parsePageContent(answer: unknown): PageContent {
  let value: unknown;
  try {
    value = typeof answer === "string" && answer.length <= ANSWER_CHARS ? JSON.parse(answer) : undefined;
  } catch {
    value = undefined;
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
  const page = parsePageFacts(said.page);
  if (page !== undefined) content.page = page;
  return content;
}

/** The same address without its fragment: what a request for the document names. */
export function withoutFragment(url: string): string {
  const at = url.indexOf("#");
  return at < 0 ? url : url.slice(0, at);
}
