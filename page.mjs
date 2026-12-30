import { Yoga } from "@opentui/core"

export const PAGE_PADDING = Object.freeze({ left: 12, right: 12, top: 1, bottom: 1 })
export const HEADING_OUTSET = 2

const edges = [
  ["left", Yoga.Edge.Left, "paddingLeft"],
  ["right", Yoga.Edge.Right, "paddingRight"],
  ["top", Yoga.Edge.Top, "paddingTop"],
  ["bottom", Yoga.Edge.Bottom, "paddingBottom"],
]

function original(value) {
  if (value.unit === Yoga.Unit.Undefined) return undefined
  if (value.unit === Yoga.Unit.Percent) return `${value.value}%`
  return Number.isFinite(value.value) ? value.value : undefined
}

// Inset the complete Markdown document so every native block shares one page
// layout. Preserve the host's original edge values for /md off and cleanup.
export function attachPage(node) {
  const saved = edges.map(([, edge, key]) => [key, original(node.getPadding(edge))])
  node.paddingLeft = PAGE_PADDING.left
  node.paddingRight = PAGE_PADDING.right
  node.paddingTop = PAGE_PADDING.top
  node.paddingBottom = PAGE_PADDING.bottom
  updatePage(node)
  return () => {
    for (const [key, value] of saved) Reflect.set(node, key, value)
  }
}

// OpenCode's message container can have asymmetric native insets. Compensate
// inside the page so the final visible left and right gutters are equal.
export function updatePage(node) {
  const parent = node.parent
  const outerLeft = parent ? node.x - parent.x : 0
  const outerRight = parent ? parent.x + parent.width - node.x - node.width : 0
  const imbalance = Number.isFinite(outerLeft) && Number.isFinite(outerRight)
    ? Math.round(outerLeft - outerRight) : 0
  const horizontal = {
    left: PAGE_PADDING.left + Math.max(0, -imbalance),
    right: PAGE_PADDING.right + Math.max(0, imbalance),
  }
  for (const [name, edge, key] of edges.slice(0, 2)) {
    const value = horizontal[name]
    const current = node.getPadding(edge)
    if (current.unit !== Yoga.Unit.Point || current.value !== value) Reflect.set(node, key, value)
  }
}

export function pagePadding(node) {
  return Object.fromEntries(edges.map(([name, edge]) => [name, node.getPadding(edge).value]))
}

export function pageContentWidth(node) {
  const padding = pagePadding(node)
  const left = Number.isFinite(padding.left) ? padding.left : 0
  const right = Number.isFinite(padding.right) ? padding.right : 0
  return Math.max(0, node.width - left - right)
}

export function pageContentBox(node) {
  const padding = pagePadding(node)
  const left = Number.isFinite(padding.left) ? padding.left : 0
  return { x: node.x + left, width: pageContentWidth(node) }
}

export function pageHeadingWidth(node) {
  return pageContentWidth(node) + HEADING_OUTSET * 2
}
