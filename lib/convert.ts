import { Readability } from "@mozilla/readability"
import TurndownService from "turndown"
import { gfm } from "turndown-plugin-gfm"

import { convertFootnotes, FOOTNOTE_DEF_ATTR, FOOTNOTE_REF_ATTR } from "./footnotes"
import { buildFrontmatter, extractDoi, singleLineMeta, type Meta } from "./frontmatter"
import { escapeTagOpen, linkTarget, stripInvisible } from "./text"

export { applyTags, buildFrontmatter, type Meta } from "./frontmatter"

export type CaptureMode = "reader" | "full" | "selection"

export interface Options {
  mode: CaptureMode
  images: boolean // include images
  links: boolean // include links
  frontmatter: boolean // prepend YAML metadata
  absoluteUrls: boolean // resolve relative -> absolute
}

export const DEFAULT_OPTIONS: Options = {
  mode: "reader",
  images: true,
  links: true,
  frontmatter: true,
  absoluteUrls: true
}

// Never-rendered markup. Always safe to drop.
const NON_CONTENT = ["script", "style", "noscript", "template", "svg", "link", "meta"]

// Fixed UI/affordance strings that platforms render as visible text around media —
// pure noise in a Markdown capture (Medium repeats the first one ~15x per article).
// Matched only against a LEAF element whose ENTIRE text equals the phrase, so an
// image, caption, or real paragraph is never removed. Lowercased for comparison.
const JUNK_PHRASES = new Set([
  "press enter or click to view image in full size",
  "press enter or click to view image in full screen"
])

// Consent/cookie banners only. Readability already handles nav, ads and sidebars —
// measured identical output with and without stripping them — so anything broader
// here is pure downside. Two production bugs came from over-broad entries:
//   [class*='cky']        matched "sticky-header"  -> deleted <html> on Wikipedia
//   [class*='newsletter'] matched Substack's post wrapper -> deleted the article
// Keep this list narrow and token-anchored. The size guard below is the real backstop.
const CONSENT_SELECTORS = [
  "[id*='cookie-banner' i]", "[class*='cookie-banner' i]",
  "[id*='cookie-notice' i]", "[class*='cookie-notice' i]",
  "[id*='cookie-consent' i]", "[class*='cookie-consent' i]",
  "[id*='consent-banner' i]", "[class*='consent-banner' i]",
  "[id*='cookieyes' i]", "[class^='cky-' i]", "[class*=' cky-' i]", "[id^='cky-' i]",
  "[class*='onetrust' i]", "[id*='onetrust' i]",
  "[id*='gdpr' i]", "[class*='gdpr' i]"
]

const JUNK_SELECTORS = [...NON_CONTENT, ...CONSENT_SELECTORS]

// An element holding this much of the page's text is content, not a banner.
const CONTENT_SHARE_LIMIT = 0.25

const textLen = (n: Node | null) => (n?.textContent || "").replace(/\s+/g, " ").trim().length

function stripJunk(root: ParentNode) {
  const doc = (root as Element).ownerDocument ?? (root as Document)
  const pageText = textLen((doc.body ?? root) as Node)

  root.querySelectorAll(NON_CONTENT.join(",")).forEach((el) => el.remove())

  // Accessibility skip-links ("Skip to main content") are visually hidden, so they
  // read as pure noise in the output. Matched on text rather than class: MDN and
  // others ship them with no class at all. Deliberately narrow — must be an in-page
  // anchor, start with "skip to", and be short — so a real link that happens to
  // begin with the word "skip" is never touched.
  root.querySelectorAll("a[href^='#']").forEach((a) => {
    const text = (a.textContent || "").trim()
    if (text.length <= 40 && /^skip to\b/i.test(text)) a.remove()
  })

  // Platform image-zoom affordance text ("Press enter or click to view image in
  // full size"). Only a leaf element whose whole text is the exact phrase — never
  // an element containing an <img>, so the image itself always survives.
  root.querySelectorAll("*").forEach((el) => {
    if (el.children.length === 0 && JUNK_PHRASES.has((el.textContent || "").trim().toLowerCase())) el.remove()
  })

  // Images injected by other browser extensions are never page content.
  root.querySelectorAll("img[src]").forEach((img) => {
    const src = (img as HTMLImageElement).getAttribute("src") || ""
    if (/^(chrome|moz|safari-web)-extension:/i.test(src)) img.remove()
  })

  root.querySelectorAll(CONSENT_SELECTORS.join(",")).forEach((el) => {
    // Never remove structural roots — a loose selector matching <html> wipes the document.
    const tag = el.tagName
    if (el === doc.documentElement || el === doc.body || tag === "HTML" || tag === "BODY" || tag === "HEAD") return
    // Never remove something that holds a big share of the page. A consent banner is
    // small; if this element isn't, the selector matched real content by accident.
    if (pageText > 0 && textLen(el) > pageText * CONTENT_SHARE_LIMIT) return
    el.remove()
  })
}

// new URL() happily preserves "javascript:" and "data:", so without a check a
// hostile page can plant a live payload in the markdown we hand the user. We
// never render it, but whatever they paste it into might.
// Links: no data: — a data: link is only ever an exfil/payload trick.
// Images: data: allowed, inline chart/logo images are legitimate page content.
const LINK_SCHEMES = ["http:", "https:", "mailto:"]
const IMG_SCHEMES = ["http:", "https:", "data:"]

/**
 * Resolve `raw` against `base` and reject unsafe schemes.
 * Returns the resolved href, the original (when not absolutizing), or null to drop.
 */
function safeUrl(raw: string, base: string, allowed: string[], absolute: boolean): string | null {
  try {
    const url = new URL(raw, base)
    if (!allowed.includes(url.protocol)) return null
    if (url.protocol === "data:" && !url.pathname.startsWith("image/")) return null
    return absolute ? url.href : raw
  } catch {
    // Unparseable even with a base — a relative path on a page with no base URI.
    // Not a scheme risk (no colon), so keep it as-is rather than losing the link.
    return /^[a-z][a-z0-9+.-]*:/i.test(raw) ? null : raw
  }
}

/**
 * Scheme-sanitize every URL, and optionally rewrite relative -> absolute.
 * Always runs: sanitizing must not be conditional on the absoluteUrls toggle.
 */
// A hidden block this long is a decoy article or a closed menu, so it always goes.
const LARGE_HIDDEN_CHARS = 200

/** Hidden MathML beside a rendered equation (Wikipedia) is where the LaTeX comes from. */
function isMathSource(el: Element): boolean {
  const math = el.matches("math") ? el : el.querySelector("math")
  return !!math && math.textContent?.trim() === el.textContent?.trim()
}

/**
 * Remove from `clone` every element that is invisible in the live page.
 *
 * Real bug: a Webflow blog embedded the full body of each related post in a
 * `div.hidden-blog-content` (hidden by an external stylesheet). Readability scored
 * that block above the real article, so capturing a FAQ page returned a completely
 * different post — correct title, wrong body, no error. Extracting content the
 * user cannot see is never right. Short hidden text matters too: it is an easy way to
 * slip instructions to the model a capture gets pasted into.
 *
 * Not caught: text hidden by transparency, size or colour. Pages also use those on real
 * content, such as sections that fade in on scroll.
 *
 * Reads computed style from the LIVE document (a detached clone has neither layout
 * nor stylesheets) but only ever mutates the clone, so the page itself is untouched.
 * Bails out if the two trees don't line up 1:1 — better to keep hidden content than
 * to delete the wrong nodes on a guess.
 */
function dropHiddenContent(live: Document, clone: Document) {
  const view = live.defaultView
  if (!view?.getComputedStyle) return // no layout engine (jsdom): skip rather than guess

  const liveEls = live.querySelectorAll("*")
  const cloneEls = clone.querySelectorAll("*")
  if (liveEls.length !== cloneEls.length) return

  const controlledIds = new Set(
    Array.from(live.querySelectorAll("[aria-controls]")).flatMap((el) => el.getAttribute("aria-controls")!.split(/\s+/))
  )
  // Outside <body> is the <head>, which Readability reads the title from.
  const mayKeepWhenShort = (el: Element) => !live.body?.contains(el) || controlledIds.has(el.id) || isMathSource(el)

  for (let i = 0; i < liveEls.length; i++) {
    const el = liveEls[i]
    // Document order puts an ancestor before its children, so hiding a container
    // takes its whole subtree with it and the children cost nothing to skip.
    const length = (el.textContent || "").trim().length
    if (!length) continue
    // Never drop content inside a native <details>: a collapsed accordion answer
    // is real, user-revealable content, and some browsers compute its panel as
    // hidden while closed. FAQ pages are built entirely from these — dropping them
    // returns the questions with no answers. Decoys like hidden-blog-content live
    // in plain divs, so the decoy fix is unaffected.
    if (el.closest("details")) continue
    let style: CSSStyleDeclaration
    try {
      style = view.getComputedStyle(el)
    } catch {
      continue
    }
    if (style.display !== "none" && style.visibility !== "hidden") continue
    if (length < LARGE_HIDDEN_CHARS && mayKeepWhenShort(el)) continue
    cloneEls[i].remove()
  }
}

/** The same node in the clone, found by position. Only valid before the clone is changed. */
function nodeInClone(node: Node, live: Document, clone: Document): Node | null {
  const path: number[] = []
  for (let n = node; n !== live; n = n.parentNode) {
    if (!n.parentNode) return null
    path.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n))
  }
  return path.reduce<Node | null>((at, index) => at?.childNodes[index] ?? null, clone)
}

/** The user's selection as ranges over the clone. They stay correct as hidden nodes are removed. */
function selectedRanges(live: Document, clone: Document): Range[] {
  const selection = live.getSelection()
  if (!selection || selection.isCollapsed) return []
  return Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i)).flatMap((range) => {
    const start = nodeInClone(range.startContainer, live, clone)
    const end = nodeInClone(range.endContainer, live, clone)
    if (!start || !end) return []
    const copy = clone.createRange()
    copy.setStart(start, range.startOffset)
    copy.setEnd(end, range.endOffset)
    return [copy]
  })
}

function normalizeUrls(root: ParentNode, base: string, absolute: boolean) {
  root.querySelectorAll("a[href]").forEach((a) => {
    const href = safeUrl(a.getAttribute("href")!, base, LINK_SCHEMES, absolute)
    // turndown renders an <a> with no href as its bare text, which is what we want
    if (href === null) a.removeAttribute("href")
    else a.setAttribute("href", href)
  })
  root.querySelectorAll("img[src]").forEach((img) => {
    const src = safeUrl(img.getAttribute("src")!, base, IMG_SCHEMES, absolute)
    if (src === null) img.remove()
    else img.setAttribute("src", src)
  })
}

/** Last steps on extracted HTML. Footnotes first: they match #fragment links, which absolutizing rewrites. */
function finalizeHtml(root: ParentNode, base: string, absolute: boolean) {
  convertFootnotes(root, base)
  normalizeUrls(root, base, absolute)
}

const LAZY_SRC_ATTRS = ["data-src", "data-original", "data-lazy-src", "data-url", "data-lazy"]
const LAZY_SRCSET_ATTRS = ["data-srcset", "data-lazy-srcset", "srcset"]
const PLACEHOLDER_SRC = /^data:|(?:^|[/_-])(?:placeholder|blank|spacer|transparent|lazy|pixel)[^/]*\.(?:gif|png|svg|jpe?g|webp)(?:[?#]|$)/i

function largestCandidate(srcset: string): string | undefined {
  const candidates = srcset
    .split(/,\s+/)
    .map((entry) => entry.trim().split(/\s+/))
    .filter(([url]) => url)
    .map(([url, descriptor]) => ({ url, weight: parseFloat(descriptor) || 1 }))
  return candidates.reduce<{ url?: string; weight: number }>((best, c) => (c.weight > best.weight ? c : best), { weight: 0 }).url
}

function firstAttr(el: Element | null | undefined, names: string[]): string | undefined {
  for (const name of names) {
    const value = el?.getAttribute(name)?.trim()
    if (value) return value
  }
  return undefined
}

/**
 * Lazy loaders keep the real image in a data attribute until it scrolls into view,
 * so anything below the fold arrives as a blank pixel or no image at all. A real
 * src is left alone: only an empty or placeholder one gets replaced.
 */
function resolveLazyImages(root: ParentNode) {
  root.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src")?.trim()
    if (src && !PLACEHOLDER_SRC.test(src)) return
    const srcset = firstAttr(img, LAZY_SRCSET_ATTRS) ?? firstAttr(img.closest("picture")?.querySelector("source"), LAZY_SRCSET_ATTRS)
    const real = firstAttr(img, LAZY_SRC_ATTRS) ?? (srcset && largestCandidate(srcset))
    if (real) img.setAttribute("src", real)
  })
}

/** A fence longer than any run of backticks inside, so code can't close its own block. */
function fencedBlock(code: string, lang: string): string {
  const longestRun = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length))
  const fence = "`".repeat(Math.max(3, longestRun + 1))
  return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`
}

// TeX is written out unescaped. Each change is invisible in rendered math, but stops the
// source from forming a link, a tag or a new paragraph where math isn't rendered.
const safeTex = (tex: string): string =>
  tex.replace(/\n\s*\n/g, "\n").replace(/\](?=[([])/g, "] ").replace(/<(?=[a-z/!?])/gi, "< ")

const KEPT_ATTRIBUTES: Record<string, string[]> = { A: ["href"], IMG: ["src", "alt"], TD: ["colspan", "rowspan"], TH: ["colspan", "rowspan"] }

/** GFM can't express a table with no header row, so it stays HTML, minus anything active. */
function inertHtml(node: Element): string {
  const copy = node.cloneNode(true) as Element
  for (const el of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
    const kept = KEPT_ATTRIBUTES[el.nodeName] ?? []
    for (const { name } of Array.from(el.attributes)) if (!kept.includes(name)) el.removeAttribute(name)
  }
  // A blank line would end the HTML block and turn the rest back into Markdown.
  return `\n\n${copy.outerHTML.replace(/\n\s*\n/g, "\n")}\n\n`
}

function makeTurndown(opts: Options): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    fence: "```",
    emDelimiter: "_",
    linkStyle: "inlined",
    keepReplacement: (_content, node) => inertHtml(node as unknown as Element)
  })
  td.use(gfm)

  const escapeMarkdown = td.escape.bind(td)
  td.escape = (text) => escapeTagOpen(escapeMarkdown(text))

  // Turndown writes alt text and titles out unescaped, so they could close the link early.
  const attribute = (el: Element, name: string) => td.escape((el.getAttribute(name) ?? "").replace(/\s+/g, " ").trim())
  const titlePart = (el: Element) => {
    const title = attribute(el, "title").replace(/"/g, '\\"')
    return title && ` "${title}"`
  }
  td.addRule("safeLink", {
    filter: (node) => node.nodeName === "A" && !!node.getAttribute("href"),
    replacement: (content, node) => {
      const el = node as unknown as Element
      return `[${content}](${linkTarget(el.getAttribute("href")!)}${titlePart(el)})`
    }
  })
  td.addRule("safeImage", {
    filter: "img",
    replacement: (_content, node) => {
      const el = node as unknown as Element
      const src = el.getAttribute("src")
      return src ? `![${attribute(el, "alt")}](${linkTarget(src)}${titlePart(el)})` : ""
    }
  })

  // Math renderers paint the same expression twice: a MathML tree for screen
  // readers AND a visual HTML tree. Turndown reads both, so "E=mc^2" arrives as
  // "E\=mc2E=mc^2E\=mc2". Both KaTeX and MathJax stash the original TeX in an
  // <annotation>, so we can emit real LaTeX instead — which is what an LLM wants.
  td.addRule("math", {
    filter: (node) =>
      node.nodeName === "MJX-CONTAINER" ||
      node.nodeName === "MATH" ||
      (typeof node.className === "string" && /(^|\s)katex(\s|$)/.test(node.className)),
    replacement: (content, node) => {
      const el = node as unknown as Element
      const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
      if (!tex) {
        // No TeX available: fall back to the accessible layer only, never both.
        const mathml = el.querySelector("math")?.textContent?.trim()
        return mathml ? td.escape(mathml) : content
      }
      const display =
        /katex-display/.test(el.className || "") ||
        el.getAttribute("display") === "block" ||
        el.querySelector("math")?.getAttribute("display") === "block"
      return display ? `\n\n$$${safeTex(tex)}$$\n\n` : `$${safeTex(tex)}$`
    }
  })

  // Prism puts the language on the <pre>, not the <code>, so the GFM plugin's
  // fence rule finds no language and emits a bare ``` — losing syntax context.
  td.addRule("fencedCodeBlockWithLang", {
    filter: (node) => node.nodeName === "PRE" && node.firstChild?.nodeName === "CODE",
    replacement: (_content, node) => {
      const el = node as unknown as Element
      const code = el.firstChild as Element
      // Check the <code> first (hljs/standard), then the <pre> (Prism).
      const classes = `${code.getAttribute?.("class") || ""} ${el.getAttribute("class") || ""}`
      // `brush: js` is MDN's convention (SyntaxHighlighter legacy) — 17 of the 18
      // code blocks on a typical MDN reference page use it, so without this every
      // MDN capture loses its language tags.
      const lang = (/(?:language|lang)-([\w+#.-]+)/.exec(classes) || /brush:\s*([\w+#-]+)/.exec(classes))?.[1] || ""
      const text = (code.textContent || "").replace(/\n+$/, "")
      return fencedBlock(text, lang)
    }
  })

  // GitHub's wrapper. Replaces the GFM plugin's rule, whose fence is always three backticks.
  const githubLang = (node: HTMLElement) => /highlight-(?:text|source)-([a-z0-9]+)/.exec(node.className)?.[1]
  td.addRule("githubCodeBlock", {
    filter: (node) => node.nodeName === "DIV" && !!githubLang(node) && node.firstChild?.nodeName === "PRE",
    replacement: (_content, node) => {
      const el = node as HTMLElement
      return fencedBlock((el.firstChild!.textContent || "").replace(/\n+$/, ""), githubLang(el)!)
    }
  })

  // Rules, not literal text: Turndown would escape the brackets in "[^1]". A page can
  // set these attributes itself, and the value is written out unescaped, so only a
  // plain number counts. Anything else would let a page inject raw Markdown.
  const isNumericAttr = (node: HTMLElement, attr: string) => /^\d+$/.test(node.getAttribute(attr) ?? "")
  td.addRule("footnoteReference", {
    filter: (node) => node.nodeName === "SPAN" && isNumericAttr(node, FOOTNOTE_REF_ATTR),
    replacement: (_content, node) => `[^${(node as unknown as Element).getAttribute(FOOTNOTE_REF_ATTR)}]`
  })
  td.addRule("footnoteDefinition", {
    filter: (node) => node.nodeName === "DIV" && isNumericAttr(node, FOOTNOTE_DEF_ATTR),
    replacement: (content, node) => {
      const label = (node as unknown as Element).getAttribute(FOOTNOTE_DEF_ATTR)
      // Later paragraphs must be indented or the note ends at the first blank line.
      const body = content.trim().split("\n").map((line, i) => (i && line ? `    ${line}` : line)).join("\n")
      return `\n\n[^${label}]: ${body}\n\n`
    }
  })

  if (!opts.images) td.addRule("dropImages", { filter: "img", replacement: () => "" })
  if (!opts.links) {
    td.addRule("unwrapLinks", { filter: "a", replacement: (content) => content })
  }
  return td
}

/**
 * Pull article metadata out of the first JSON-LD block that describes the page.
 * Modern CMSs (Substack, Ghost, most news sites) put the real publish date here
 * and expose only `article:modified_time` as a meta tag — so without this, a
 * republished post reports the wrong date and most Substack posts report none.
 * Never throws: malformed JSON-LD is common and must not break extraction.
 */
function readJsonLd(doc: Document): { date?: string; description?: string; author?: string } {
  const ARTICLE_TYPES = ["Article", "NewsArticle", "BlogPosting", "TechArticle", "Report"]
  const out: { date?: string; description?: string; author?: string } = {}

  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    let parsed: unknown
    try {
      parsed = JSON.parse(script.textContent || "")
    } catch {
      continue
    }
    // A page may ship a bare object, an array, or an @graph wrapper.
    const graph = (parsed as { "@graph"?: unknown })?.["@graph"]
    const nodes = (Array.isArray(parsed) ? parsed : Array.isArray(graph) ? graph : [parsed]) as Record<string, any>[]

    for (const node of nodes) {
      if (!node || typeof node !== "object") continue
      const types = [node["@type"]].flat().filter((t) => typeof t === "string")
      if (!types.some((t) => ARTICLE_TYPES.includes(t))) continue

      out.date ||= typeof node.datePublished === "string" ? node.datePublished : undefined
      out.description ||= typeof node.description === "string" ? node.description : undefined
      // author is either a string, an object with .name, or an array of either
      const names = [node.author]
        .flat()
        .map((author) => (typeof author === "string" ? author : author?.name))
        .filter((name): name is string => typeof name === "string" && !!name.trim())
      out.author ||= names.length ? names.join(" and ") : undefined

      if (out.date && out.description && out.author) return out
    }
  }
  return out
}

/** First non-empty `content` attribute among the given meta selectors. */
function metaContent(doc: Document, selectors: string[]): string | undefined {
  for (const sel of selectors) {
    const content = doc.querySelector(sel)?.getAttribute("content")?.trim()
    if (content) return content
  }
  return undefined
}

function allMetaContent(doc: Document, name: string): string[] {
  return Array.from(doc.querySelectorAll(`meta[name='${name}']`))
    .map((el) => el.getAttribute("content")?.trim() ?? "")
    .filter(Boolean)
}

/**
 * Every author of a paper. Journals repeat citation_author once per person, so a
 * single lookup credits an eight-author paper to its first author alone. PubMed
 * uses one semicolon-separated citation_authors tag instead.
 */
function citationAuthors(doc: Document): string | undefined {
  const each = allMetaContent(doc, "citation_author")
  const list = each.length ? each : (allMetaContent(doc, "citation_authors")[0] ?? "").split(";").map((a) => a.trim()).filter(Boolean)
  return list.length ? list.join(" and ") : undefined
}

function readCitationFields(doc: Document): Pick<Meta, "doi" | "journal" | "volume" | "issue" | "pages"> {
  // Every tag, not the first: journals list PMID and ISSN as DC.Identifier too.
  const doi = ["citation_doi", "prism.doi", "DC.Identifier", "DC.identifier", "dc.identifier"]
    .flatMap((name) => allMetaContent(doc, name))
    .map((value) => extractDoi(value))
    .find(Boolean)
  const firstPage = metaContent(doc, ["meta[name='citation_firstpage']"])
  const lastPage = metaContent(doc, ["meta[name='citation_lastpage']"])
  return {
    doi,
    journal: metaContent(doc, ["meta[name='citation_journal_title']", "meta[name='prism.publicationName']"]),
    volume: metaContent(doc, ["meta[name='citation_volume']"]),
    issue: metaContent(doc, ["meta[name='citation_issue']"]),
    pages: firstPage && lastPage && firstPage !== lastPage ? `${firstPage}-${lastPage}` : firstPage
  }
}

/** Pure: HTML string -> Markdown. Works in Node (Turndown ships a parser). */
export function htmlToMarkdown(html: string, opts: Options, meta?: Meta): string {
  const md = makeTurndown(opts).turndown(html).trim()
  const body = stripInvisible(md.replace(/\n{3,}/g, "\n\n"))
  return opts.frontmatter && meta ? buildFrontmatter(meta) + body + "\n" : body + "\n"
}

/**
 * Guard the return path: empty output should say so rather than handing back a
 * blank preview with no explanation. Images count as content — a gallery page
 * has no text but is still worth converting.
 * `clone` must be the detached copy: in the live page, this would load every image.
 */
function resultOrEmpty(html: string, meta: Meta, clone: Document): { html: string; meta: Meta } | { error: string } {
  const probe = clone.createElement("div")
  probe.innerHTML = html
  const hasText = (probe.textContent || "").trim().length > 0
  const hasMedia = !!probe.querySelector("img, picture, video, table")
  if (!hasText && !hasMedia) return { error: "Nothing to convert on this page." }
  return { html, meta }
}

/** DOM-side: pull HTML + metadata from the live page per mode. Page script only. */
export function extractFromDom(opts: Options, doc: Document = document): { html: string; meta: Meta } | { error: string } {
  const res = extractPage(opts, doc)
  return "error" in res ? res : { ...res, meta: singleLineMeta(res.meta) }
}

function extractPage(opts: Options, doc: Document): { html: string; meta: Meta } | { error: string } {
  const base = doc.baseURI || doc.location?.href || ""
  const ld = readJsonLd(doc)

  // og:title is the publisher's declared title. Prefer it over Readability's guess,
  // which splits <title> on ": " and keeps only the tail — assuming a
  // "Site Name: Article" pattern. On "Jakob's Law: Why AI Products Fail" that
  // heuristic eats the actual subject of the piece.
  const ogTitle = metaContent(doc, ["meta[property='og:title']"])
  const meta: Meta = { title: ogTitle || doc.title, url: doc.location?.href || base, ...readCitationFields(doc) }

  // citation_* are the Google Scholar tags used by arXiv, PubMed and most journals.
  // They name the paper's authors; a plain author tag on a journal can name the site.
  meta.author =
    citationAuthors(doc) ??
    metaContent(doc, ["meta[name='author']", "meta[property='article:author']"]) ??
    ld.author

  // Order matters: a real published date beats JSON-LD, which beats a modified
  // date. Substack ships only modified_time as a meta tag, so without the
  // JSON-LD step in the middle every Substack capture loses its date.
  meta.date =
    metaContent(doc, [
      "meta[property='article:published_time']",
      "meta[name='date']",
      "meta[name='citation_publication_date']",
      "meta[name='citation_date']"
    ]) ??
    ld.date ??
    metaContent(doc, ["meta[property='article:modified_time']"]) ??
    doc.querySelector("time[datetime]")?.getAttribute("datetime")?.trim() ??
    undefined

  // The subtitle/deck. Real context for an LLM ("Part 1 of 3"), and cheap.
  // Skip oversized ones: some sites dump the whole article into description.
  const description = metaContent(doc, [
    "meta[name='description']",
    "meta[property='og:description']"
  ]) ?? ld.description
  if (description && description.length <= 300) meta.description = description

  // Work only on a detached clone. It can't change the live page, and nothing in it loads:
  // an <img> built in the live document would fetch its source, breaking "zero requests".
  const clone = doc.cloneNode(true) as Document
  // Both must run before stripJunk, while clone and live tree still line up 1:1.
  const ranges = opts.mode === "selection" ? selectedRanges(doc, clone) : []
  dropHiddenContent(doc, clone)

  if (opts.mode === "selection") {
    if (!ranges.length) return { error: "Nothing selected. Highlight text first." }
    const div = clone.createElement("div")
    div.append(...ranges.map((range) => range.cloneContents()))
    stripJunk(div)
    resolveLazyImages(div)
    finalizeHtml(div, base, opts.absoluteUrls)
    return resultOrEmpty(div.innerHTML, meta, clone)
  }

  stripJunk(clone)
  resolveLazyImages(clone)

  if (opts.mode === "reader") {
    // Readability throws on malformed/stripped documents. Never fail the whole
    // conversion for it — fall through to full-page instead.
    // Readability DESTRUCTIVELY mutates the document it parses. Give it a throwaway
    // copy, or the full-page fallback below returns a gutted DOM (half the page).
    let article: ReturnType<Readability["parse"]> = null
    try {
      const rdDoc = clone.cloneNode(true) as Document
      // Same hyphen trap one level up: Wikipedia wraps each heading in
      // div.mw-heading, and Readability deletes the wrapper with the heading inside.
      rdDoc.querySelectorAll(".mw-editsection").forEach((el) => el.remove())
      rdDoc.querySelectorAll("div > h1,div > h2,div > h3,div > h4,div > h5,div > h6").forEach((h) => {
        const wrapper = h.parentElement!
        // GitHub's wrapper also holds an empty link icon, so compare text rather than count children.
        const holdsOnlyHeading = wrapper.textContent?.trim() === h.textContent?.trim() && !wrapper.querySelector("img, picture, video")
        if (holdsOnlyHeading) wrapper.replaceWith(h)
      })
      // Readability culls H1/H2 whose class/id scores negative, and its NEGATIVE regex
      // begins with a literal "-" — so ANY hyphenated class (Substack's
      // "header-anchor-post") deletes the heading. Blank the attributes on this
      // throwaway copy so section headings survive; structure matters for Markdown.
      rdDoc.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((h) => {
        h.removeAttribute("class")
        h.removeAttribute("id")
      })
      // keepClasses: Readability's cleanup strips class attributes, which takes the
      // language off every <pre>/<code> — so Reader mode emitted bare fences while
      // Full page kept them. Classes are invisible to Markdown output otherwise;
      // our fence and math rules are the only things that read them.
      article = new Readability(rdDoc, { keepClasses: true }).parse()
    } catch {
      article = null
    }
    // Compare against the STRIPPED clone: the live body's textContent counts inline
    // <style>/<script> source, which on page-builder sites dwarfs the real prose and
    // would make this ratio meaningless.
    const bodyText = clone.body?.textContent || ""
    const bodyLen = bodyText.replace(/\s+/g, " ").trim().length
    const artLen = (article?.textContent || "").replace(/\s+/g, " ").trim().length
    // Fallback: Readability missing OR grabbed a tiny sliver (consent div / page-builder truncation)
    if (article && artLen > 200 && (bodyLen === 0 || artLen > bodyLen * 0.25)) {
      // Reconcile the two title sources. Readability cleans <title> heuristically:
      // good at dropping a trailing " | Site Name", bad at ": " which it assumes is
      // a site prefix. Compare against og:title to tell the two cases apart:
      //   og "Jakob's Law: Why AI Products Fail"  vs  rd "Why AI Products Fail"
      //     -> rd is a SUFFIX: it chopped a real leading part, keep og
      //   og "Array.prototype.map() - JavaScript | MDN"  vs  rd "...- JavaScript"
      //     -> rd is a PREFIX: it stripped the site name, keep rd
      const rdTitle = article.title?.trim()
      if (rdTitle) {
        const chompedLeadingPart = !!ogTitle && ogTitle !== rdTitle && ogTitle.endsWith(rdTitle)
        if (!chompedLeadingPart) meta.title = rdTitle
      }
      // Readability bylines can pick up footer junk ("Authority control databases…").
      // A real byline is short; anything else is noise.
      const byline = article.byline?.trim()
      const plausible = !!byline && byline.length <= 60 && byline.split(/\s+/).length <= 6
      if (!meta.author && plausible) meta.author = byline
      const wrap = clone.createElement("div")
      wrap.innerHTML = article.content
      finalizeHtml(wrap, base, opts.absoluteUrls)
      return { html: wrap.innerHTML, meta }
    }
    // fall through to full-page
  }

  const bodyClone = clone.body || clone.documentElement
  finalizeHtml(bodyClone, base, opts.absoluteUrls)
  return resultOrEmpty(bodyClone.innerHTML, meta, clone)
}
