// OpenTUI 0.9 explicitly assigns Markdown's background to native text leaves,
// including when it restyles an already decorated code block. Inherit our
// panel's surface at those update boundaries; leave inline span backgrounds,
// syntax attributes and native text/selection buffers alone.
export function attachBlockBackgrounds(node, quotes, panels) {
  const keys = ["baseStyle", "setCode"]
  if (!keys.every(key => typeof node[key] === "function")
    || !Array.isArray(node._shown) || !Array.isArray(node._doc?.blocks)) return () => {}
  const originals = Object.fromEntries(keys.map(key => [key, node[key]]))
  const descriptors = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(node, key)]))
  const wrappers = {
    baseStyle(index) {
      const style = originals.baseStyle.call(node, index)
      if (!node.conceal) return style
      for (let at = index; at !== undefined; at = node._doc.blocks[at]?.parent) {
        const quote = node._shown[at]?.container
        if (quotes.has(quote) && !quote.isDestroyed) return { ...style, bg: quote.backgroundColor }
      }
      return style
    },
    setCode(index, code) {
      const result = originals.setCode.call(node, index, code)
      const panel = panels.get(code)
      if (node.conceal && panel && !panel.isDestroyed && code.parent === panel)
        code.bg = panel.backgroundColor
      return result
    },
  }
  for (const [key, wrapper] of Object.entries(wrappers)) node[key] = wrapper
  return () => {
    for (const [key, wrapper] of Object.entries(wrappers)) {
      if (node[key] !== wrapper) continue
      if (descriptors[key]) Object.defineProperty(node, key, descriptors[key])
      else delete node[key]
    }
  }
}
