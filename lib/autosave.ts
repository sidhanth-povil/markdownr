// chrome.storage.sync rejects writes past 120 a minute, which typing can reach.
export const SAVE_DELAY_MS = 500

/**
 * Save once edits pause. Chrome destroys the popup the moment it closes, so a pending
 * save also runs on pagehide, or the last edit would be lost. Returns a cancel function.
 */
export function saveSoon(save: () => void, page: EventTarget = window, delay = SAVE_DELAY_MS): () => void {
  const cancel = () => {
    clearTimeout(timer)
    page.removeEventListener("pagehide", run)
  }
  const run = () => {
    cancel()
    save()
  }
  const timer = setTimeout(run, delay)
  page.addEventListener("pagehide", run)
  return cancel
}
