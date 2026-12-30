import assert from "node:assert/strict"
import test from "node:test"
import { Yoga } from "@opentui/core"
import { attachPage, HEADING_OUTSET, PAGE_PADDING, pageContentBox, pageContentWidth, pageHeadingWidth, pagePadding, updatePage } from "../page.mjs"

const edges = {
  left: Yoga.Edge.Left,
  right: Yoga.Edge.Right,
  top: Yoga.Edge.Top,
  bottom: Yoga.Edge.Bottom,
}
const keys = { left: "paddingLeft", right: "paddingRight", top: "paddingTop", bottom: "paddingBottom" }

function fixture(values = {}) {
  const node = {
    width: 80,
    getPadding(edge) {
      const name = Object.keys(edges).find(key => edges[key] === edge)
      const value = this[keys[name]]
      if (value === undefined) return { unit: Yoga.Unit.Undefined, value: NaN }
      if (typeof value === "string") return { unit: Yoga.Unit.Percent, value: Number.parseFloat(value) }
      return { unit: Yoga.Unit.Point, value }
    },
  }
  for (const [name, value] of Object.entries(values)) node[keys[name]] = value
  return node
}

test("page padding insets every edge and reduces the content width", () => {
  const node = fixture({ left: 0, right: 0, top: 0, bottom: 0 })
  attachPage(node)
  assert.deepEqual(pagePadding(node), PAGE_PADDING)
  assert.equal(pageContentWidth(node), 56)
  assert.equal(pageHeadingWidth(node), 60)
  assert.equal(HEADING_OUTSET, 2)
  node.width = 3
  assert.equal(pageContentWidth(node), 0)
  assert.equal(pageHeadingWidth(node), HEADING_OUTSET * 2)
})

test("content boxes treat native unset padding as zero", () => {
  const node = fixture()
  node.x = 5
  assert.deepEqual(pageContentBox(node), { x: 5, width: 80 })
})

test("page padding compensates for host insets and balances visible gutters", () => {
  const node = fixture({ left: 0, right: 0, top: 0, bottom: 0 })
  node.parent = { x: 2, width: 116 }
  node.x = 5
  node.width = 113
  attachPage(node)
  assert.deepEqual(pagePadding(node), { left: 12, right: 15, top: 1, bottom: 1 })
  assert.equal(pageContentWidth(node), 86)
  assert.equal(pageHeadingWidth(node), 90)
  const contentRight = node.x + node.width - pagePadding(node).right
  const visibleLeft = node.x + pagePadding(node).left - node.parent.x
  const visibleRight = node.parent.x + node.parent.width - contentRight
  assert.equal(visibleRight, visibleLeft)

  node.x = 2
  updatePage(node)
  assert.deepEqual(pagePadding(node), { left: 15, right: 12, top: 1, bottom: 1 })
})

test("restoring a page preserves native point, percent, and unset padding", () => {
  const node = fixture({ left: 3, right: "4%", top: undefined, bottom: 2 })
  const restore = attachPage(node)
  restore()
  assert.equal(node.paddingLeft, 3)
  assert.equal(node.paddingRight, "4%")
  assert.equal(node.paddingTop, undefined)
  assert.equal(node.paddingBottom, 2)
})
