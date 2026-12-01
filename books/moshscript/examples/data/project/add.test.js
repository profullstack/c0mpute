import { test } from "node:test"
import assert from "node:assert"
import { add } from "./add.js"

test("adds", () => assert.strictEqual(add(2, 2), 4))
test("adds negatives", () => assert.strictEqual(add(-1, -2), -3))
