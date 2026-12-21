// Escaping for page-supplied text. Captured pages are untrusted, and the Markdown ends up
// in apps that render links and raw HTML, so page text must never turn into either.

// Unicode "tag" characters render as nothing but a model still reads them, and the two
// override characters make text display in a different order than it is stored.
// Scotland, Wales and England flags are the one real use of tag characters.
const INVISIBLE = /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,6}\u{E007F})|[\u{E0000}-\u{E007F}\u202D\u202E]/gu

export const stripInvisible = (text: string): string => text.replace(INVISIBLE, (_all, flag?: string) => flag ?? "")

/** Escape a "<" only where it could open a tag, so "1 < 2" stays readable. */
export const escapeTagOpen = (text: string): string => text.replace(/<(?=[a-z/!?])/gi, "\\<")

/** Make one line of plain text safe inside Markdown. */
export const escapeInline = (text: string): string => text.replace(/[\\*_`[\]<]/g, "\\$&")

/** An address that can't end the (…) part of a link or image early. */
export const linkTarget = (url: string): string => url.replace(/[\s<>\\]/g, encodeURIComponent).replace(/[()]/g, "\\$&")
