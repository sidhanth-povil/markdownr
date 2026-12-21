// Run: npm test
import assert from "node:assert"

import { SAVE_DELAY_MS, saveSoon } from "./autosave"

const PER_MINUTE_WRITE_LIMIT = 120 // chrome.storage.sync MAX_WRITE_OPERATIONS_PER_MINUTE
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  // Even someone pausing after every key can't reach Chrome's limit.
  assert.ok(60_000 / SAVE_DELAY_MS <= PER_MINUTE_WRITE_LIMIT, "autosave delay must stay under Chrome's write limit")

  // 1. A burst of edits writes once, with the last value.
  {
    const page = new EventTarget()
    const saved: string[] = []
    let cancel = () => {}
    for (const value of ["a", "ab", "abc"]) {
      cancel()
      cancel = saveSoon(() => saved.push(value), page, 10)
    }
    assert.deepEqual(saved, [], "nothing is written while typing")
    await wait(40)
    assert.deepEqual(saved, ["abc"])

    // 2. Closing after the save doesn't write the same value again.
    page.dispatchEvent(new Event("pagehide"))
    assert.deepEqual(saved, ["abc"])
  }

  // 3. Closing the popup before the delay still keeps the last edit, exactly once.
  {
    const page = new EventTarget()
    const saved: string[] = []
    saveSoon(() => saved.push("old"), page, 10)()
    saveSoon(() => saved.push("latest"), page, 10)
    page.dispatchEvent(new Event("pagehide"))
    assert.deepEqual(saved, ["latest"])
    await wait(40)
    assert.deepEqual(saved, ["latest"])
  }

  console.log("ok: all autosave checks passed")
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
