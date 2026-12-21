import { DEFAULT_OPTIONS, type Options } from "./convert"

export interface SavedSettings {
  options: Options
  tags: string
  template: string
}

const KEYS = ["options", "tags", "template"]

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const text = (v: unknown): string => (typeof v === "string" ? v : "")

/** Turns whatever chrome.storage.sync holds into settings, falling back to defaults on any odd shape. */
export function readSaved(raw: Record<string, unknown>): SavedSettings {
  return {
    options: { ...DEFAULT_OPTIONS, ...(isPlainObject(raw.options) ? (raw.options as Partial<Options>) : {}) },
    tags: text(raw.tags),
    template: text(raw.template)
  }
}

export const loadSaved = async (): Promise<SavedSettings> => readSaved(await chrome.storage.sync.get(KEYS))
