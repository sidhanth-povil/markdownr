// Run: npm test
import assert from "node:assert"

import { DEFAULT_OPTIONS } from "./convert"
import { readSaved } from "./settings"

// 1. Nothing saved yet: defaults.
assert.deepEqual(readSaved({}), { options: DEFAULT_OPTIONS, tags: "", template: "" })

// 2. Saved values win, and missing option keys keep their defaults.
assert.deepEqual(readSaved({ options: { mode: "full" }, tags: "a, b", template: "k: v" }), {
  options: { ...DEFAULT_OPTIONS, mode: "full" },
  tags: "a, b",
  template: "k: v"
})

// 3. Storage is outside our control: wrong shapes fall back instead of breaking a capture.
assert.deepEqual(readSaved({ options: "full", tags: 3, template: null }), { options: DEFAULT_OPTIONS, tags: "", template: "" })
assert.deepEqual(readSaved({ options: ["full"] }).options, DEFAULT_OPTIONS)

console.log("settings: ok")
