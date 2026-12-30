import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, CodeRenderable, ImageRenderable, MarkdownRenderable, StyledText, TextRenderable, TextTableRenderable, Yoga, rgbToHex, type Renderable, type Selection } from "@opentui/core"
import { writeFileSync } from "node:fs"
import { createRaster } from "./raster.mjs"
import { terminalFont } from "./font.mjs"
import { select, highlight, selectionForUpdate } from "./selection.mjs"
import { prettyJSON } from "./json.mjs"
import { createTypography } from "./typography"
import { appearanceFor } from "./appearance"
import { createTables } from "./tables"
import { attachFenceReuse } from "./fence-reuse.mjs"
import { attachBlockBackgrounds } from "./block-backgrounds.mjs"
import { attachPage, HEADING_OUTSET, pageContentBox, pageHeadingWidth, pagePadding, updatePage } from "./page.mjs"

// Experimental adapter: the plugin API exposes code-block overrides but no
// heading/quote/list hook yet. Wrap the MarkdownRenderable block hook on
// existing widgets, preserving OpenCode's native transcript.
export default Plugin.define({
  id: "md",
  async setup(context) {
    const raster = createRaster()
    const attached = new Map<MarkdownRenderable, { key: string; original: unknown; wrapper: unknown; mode?: string; restoreLists?: () => void; restoreTables: () => void; restoreFences: () => void; restoreBackgrounds: () => void; restorePage: () => void }>()
    const headings = new Set<Heading>()
    const nativeHeadings = new Map<Renderable, { width: unknown; left?: number | string; right?: number | string }>()
    const quotes = new Set<BoxRenderable>()
    const styledLists = new WeakSet<Renderable>()
    const styledRows = new WeakSet<Renderable>()
    const tasks = new WeakMap<TextRenderable, boolean>()
    const lists = { layouts: 0, markers: 0, passes: 0, spacing: 0 }
    let enabled = true
    let stopped = false
    let failure = ""
    let scans = 0
    let fontFamilies: string[] = await terminalFont() ?? []
    let fontRequest = 0
    const renderer = context.renderer
    const typography = createTypography(renderer)
    const tables = createTables(context.options.tableGrowth)
    const panels = new WeakMap<Renderable, CodeRenderable>()
    const codePanels = new WeakMap<CodeRenderable, BoxRenderable>()
    const fences = { created: 0, reused: 0 }
    let reusableDefault = false
    function defaultCode(render: { defaultRender: () => Renderable | null }) {
      const previous = reusableDefault
      reusableDefault = true
      try { return render.defaultRender() }
      finally { reusableDefault = previous }
    }
    const supported = () => renderer.capabilities?.kitty_graphics || renderer.capabilities?.image_protocol === "kitty"
    const color = () => rgbToHex(appearanceFor(context.themeMode).heading)
    function styleNativeHeading(node: Renderable) {
      if (!nativeHeadings.has(node)) {
        const left = node.getMargin(Yoga.Edge.Left)
        const right = node.getMargin(Yoga.Edge.Right)
        const value = (margin: typeof left) => margin.unit === Yoga.Unit.Percent ? `${margin.value}%`
          : Number.isFinite(margin.value) ? margin.value : undefined
        nativeHeadings.set(node, { width: node.width, left: value(left), right: value(right) })
      }
      node.width = "auto"
      node.marginLeft = -HEADING_OUTSET
      node.marginRight = -HEADING_OUTSET
    }
    function codePanel(code: Renderable | null, block: { text: string; lang?: string }, reusable = false) {
      // Keep native code buffers and syntax highlighting. A renderer supplied
      // by another plugin can return its own widget, which passes through.
      if (!(code instanceof CodeRenderable)) return code
      if (code.filetype === "json") code.content = prettyJSON(block.text)
      code.bg = context.theme.background.raised.base
      // Markdown's inter-block spacing belongs to the panel, not its child.
      code.marginTop = 0
      code.marginBottom = 0
      const existing = codePanels.get(code)
      if (existing && !existing.isDestroyed) return existing
      const box = new BoxRenderable(renderer, {
        width: "auto", flexDirection: "column", flexShrink: 0, marginTop: 1,
        marginLeft: 4, marginRight: 8,
        paddingLeft: 2, paddingRight: 2, paddingBottom: 1,
        backgroundColor: context.theme.background.raised.base,
      })
      const language = code.filetype || block.lang?.trim().split(/\s+/, 1)[0] || "text"
      const title = new BoxRenderable(renderer, {
        height: 1, flexShrink: 0, marginBottom: 1,
        marginLeft: -2, marginRight: -2, paddingLeft: 1, paddingRight: 1,
        backgroundColor: context.theme.background.raised.high,
      })
      title.add(new TextRenderable(renderer, {
        content: language.toLowerCase(), fg: context.theme.text.muted,
        bg: context.theme.background.raised.high, height: 1, selectable: false,
      }))
      box.add(title)
      box.add(code)
      codePanels.set(code, box)
      if (reusable) panels.set(box, code)
      fences.created++
      return box
    }
    // These registrations also cover the host's code-only Markdown fast path.
    // The general block hook below handles bare fences and other languages.
    const unregisterCode = ["json", "text", "txt", "plaintext"].map(language =>
      context.markdown.registerCodeBlockRenderer(language, (block, render) => {
        const code = defaultCode(render)
        return enabled && render.conceal ? codePanel(code, block, true) : code
      }))

    class SelectableHeading extends ImageRenderable {
      private range: { start: number; end: number } | null = null
      constructor(private layout: ReturnType<typeof raster.render>, error: (error: unknown) => void) {
        super(renderer, { width: layout.columns, height: layout.rows, source: layout.png,
          fit: "fill", protocol: "kitty", onError: error })
        this.selectable = true
      }
      replace(layout: ReturnType<typeof raster.render>) {
        this.layout = layout
        this.width = layout.columns
        this.height = layout.rows
        this.range = null
        this.source = layout.png
        this.onSelectionChanged(selectionForUpdate(renderer.getSelection(), this))
      }
      shouldStartSelection(x: number, y: number) {
        return x >= this.x && x < this.x + this.width && y >= this.y && y < this.y + this.height
      }
      onSelectionChanged(selection: Selection | null) {
        const range = select(this.layout, selection, this)
        if (range?.start !== this.range?.start || range?.end !== this.range?.end) {
          this.range = range
          this.source = highlight(this.layout, range)
          this.requestRender()
        }
        return this.hasSelection()
      }
      getSelectedText() {
        return this.range ? this.layout.text.slice(this.range.start, this.range.end) : ""
      }
      hasSelection() { return this.range !== null }
    }

    class Heading extends BoxRenderable {
      private image: SelectableHeading | undefined
      private layout: ReturnType<typeof raster.render> | undefined
      private signature = ""
      private fallback: Renderable | null = null
      private inset = -1
      private bottom = 0
      constructor(private markdown: MarkdownRenderable, private text: string, private level: number, private original: () => Renderable | null, stacked = false) {
        super(renderer, { width: "auto", height: 1, flexShrink: 0,
          marginLeft: -HEADING_OUTSET, marginRight: -HEADING_OUTSET })
        headings.add(this)
        // A new block has no computed width yet. Measure against its mounted
        // Markdown owner before the first layout, rather than painting a
        // one-row placeholder and moving the scroll anchor on the next frame.
        this.update(pageHeadingWidth(markdown), stacked)
      }
      replace(text: string, level: number, original: () => Renderable | null) {
        if (this.fallback) return false
        this.text = text
        this.level = level
        this.original = original
        this.update()
        return true
      }
      update(columns = pageHeadingWidth(this.markdown), grouped?: boolean) {
        if (this.isDestroyed || columns < 2) return
        // OpenTUI inserts a full Markdown row before the following block.
        // The heading already supplies its own bottom gap: cancel that extra
        // row on our node, leaving the native block and its styles untouched.
        // Recheck each frame because streaming can replace the next sibling.
        const siblings = this.parent?.getChildren() ?? []
        const index = siblings.indexOf(this)
        const stacked = grouped ?? siblings[index - 1] instanceof Heading
        const next = siblings[index + 1]
        // A title/subtitle group shares the preceding heading's bottom gap.
        // Don't add another full heading lead-in. Apply this even on cache
        // hits: streaming can insert/remove a paragraph between two headings.
        // Raster spacing already provides the larger top gap; omit the extra
        // Markdown row above it.
        if (this.marginTop !== 0) this.marginTop = 0
        if (this.layout && !this.fallback) {
          const padding = stacked ? 0 : this.layout.paddingTop
          this.size(this.layout.rows, padding)
        }
        const gap = next instanceof Heading ? 0 : next?.marginTop
        // 0.9 moved inter-block spacing from child margins to a parent row gap.
        const rowGap = this.parent?.getGap?.(Yoga.Gutter.Row).value || 0
        const bottom = next ? -Math.max(0, rowGap + (typeof gap === "number" && Number.isFinite(gap) ? gap : 0)) : 0
        // marginBottom/paddingTop have no property getter on older OpenTUI.
        // Read native margin state when available; remember our own inset.
        const currentBottom = typeof this.getMargin === "function" ? this.getMargin(Yoga.Edge.Bottom).value : this.bottom
        if (currentBottom !== bottom) this.marginBottom = bottom
        this.bottom = bottom
        const cellWidth = renderer.resolution ? renderer.resolution.width / renderer.terminalWidth : 16
        const cellHeight = renderer.resolution ? renderer.resolution.height / renderer.terminalHeight : 32
        const input = { text: this.text, level: this.level, columns,
          cellWidth: Math.max(4, Math.min(64, cellWidth)), cellHeight: Math.max(8, Math.min(128, cellHeight)),
          color: color(), background: rgbToHex(context.theme.background.base), fontFamilies }
        const signature = JSON.stringify(input)
        if (signature === this.signature) return
        this.signature = signature
        try {
          const result = raster.render(input)
          this.layout = result
          const padding = stacked ? 0 : result.paddingTop
          this.size(result.rows, padding)
          if (!this.image) {
            this.image = new SelectableHeading(result, error => this.fail(error))
            this.add(this.image)
          } else {
            this.image.replace(result)
          }
        } catch (error) { this.fail(error) }
      }
      private size(rows: number, padding: number) {
        if (this.inset !== padding) {
          this.paddingTop = padding
          this.inset = padding
        }
        if (this.height !== rows + padding) this.height = rows + padding
      }
      fail(error: unknown) {
        failure = String(error)
        this.image?.destroyRecursively()
        this.image = undefined
        if (!this.fallback) {
          this.fallback = this.original()
          if (this.fallback) this.add(this.fallback)
        }
        this.height = "auto"
      }
      protected destroySelf() {
        headings.delete(this)
        super.destroySelf()
      }
      inspect() {
        const node = this.image
        return node ? { x: node.x, y: node.y, width: node.width, height: node.height, text: this.text, font: this.layout?.font } : undefined
      }
    }

    // Decorate the existing native list rows only when Markdown builds/updates
    // a block. Keep their separate marker/content columns: wrapping, selection,
    // ordered starts and inline syntax remain OpenTUI's job.
    function styleLists(node: Renderable, depth = 0) {
      const rows = node.getChildren()
      const isList = node instanceof BoxRenderable && rows.length > 0 && rows.every(row => {
        const [marker, content] = row.getChildren()
        return marker instanceof TextRenderable && marker.id.endsWith("-marker") && content instanceof BoxRenderable
      })
      if (!isList) {
        for (const child of rows) styleLists(child, depth)
        return
      }
      lists.passes++
      node.width = "auto"
      // Keep outermost lists slightly left of the body padding exception.
      // Nested lists retain their indentation relative to the parent item.
      node.marginLeft = depth === 0 ? -1 : 4
      node.marginRight = depth === 0 ? 3 : 8
      node.paddingLeft = 2
      if (!styledLists.has(node)) {
        styledLists.add(node)
        lists.layouts++
      }
      for (const row of rows) {
        const [marker, content] = row.getChildren() as [TextRenderable, BoxRenderable]
        if (row instanceof BoxRenderable && !styledRows.has(row)) {
          // Native markers already include one trailing space.
          row.columnGap = 0
          styledRows.add(row)
        }
        const chunks = marker.chunks
        const first = chunks[0]
        if (!first) continue
        let text = first.text.replace(/^(\s*)[-*+•◦](?=\s|$)/u, `$1${depth % 2 ? "◦" : "•"}`)
        // OpenTUI 0.8 drops checkbox tokens from native list content. Restore
        // their parsed state in the marker; newer native checkboxes pass through.
        if (tasks.has(marker)) {
          text = text.replace(/(?:\s[☑☐])?\s*$/u, ` ${tasks.get(marker) ? "☑" : "☐"} `)
          if (marker.width !== text.length) marker.width = text.length
        }
        if (text !== first.text) {
          marker.content = new StyledText([{ ...first, text }, ...chunks.slice(1)])
          lists.markers++
        }
        styleLists(content, depth + 1)
      }
      // A final item's trailing Markdown blank line is outside the list, not
      // spacing between items. Avoid retaining it as an extra bottom row.
      const last = rows[rows.length - 1]
      if (last.marginBottom !== 0) {
        last.marginBottom = 0
        lists.spacing++
      }
    }

    // Decorate at native list update boundaries, after rows and markers exist.
    // OpenTUI 0.9 builds these after renderBlock returns.
    function attachLists(node: MarkdownRenderable) {
      const update = Reflect.get(node, "updateList")
      if (typeof update === "function" && Array.isArray(Reflect.get(node, "_shown"))) {
        const descriptor = Object.getOwnPropertyDescriptor(node, "updateList")
        const wrapper = (...args: unknown[]) => {
          // Streaming descendant rebuilds can reach a list before its new item
          // records exist. The outer native refresh will update it again.
          const childrenOf = Reflect.get(node, "childrenOf")
          const shown = Reflect.get(node, "_shown")
          if (typeof childrenOf === "function"
            && Reflect.apply(childrenOf, node, [args[0]]).some((index: number) => !shown[index])) return
          const result = Reflect.apply(update, node, args)
          const list = Reflect.get(node, "_shown")?.[args[0] as number]?.default
          if (!(list instanceof BoxRenderable) || list.isDestroyed) return result
          if (!enabled || !node.conceal) {
            if (styledLists.delete(list)) {
              list.width = "100%"
              list.marginLeft = 0
              list.marginRight = 0
              list.paddingLeft = 0
            }
            return result
          }
          let depth = 0
          for (let parent = list.parent; parent && parent !== node; parent = parent.parent) {
            if (styledLists.has(parent)) depth++
          }
          styleLists(list, depth)
          return result
        }
        Reflect.set(node, "updateList", wrapper)
        return () => {
          if (Reflect.get(node, "updateList") !== wrapper) return
          if (descriptor) Object.defineProperty(node, "updateList", descriptor)
          else Reflect.deleteProperty(node, "updateList")
        }
      }
      // 0.8 reuses lists without calling renderNode again. Only the outer call
      // walks the list, after nested native updates complete.
      const keys = ["createListRenderable", "applyListRenderable"] as const
      if (!keys.every(key => typeof Reflect.get(node, key) === "function")) return
      let nesting = 0
      const restore = keys.map(key => {
        const original = Reflect.get(node, key)
        const descriptor = Object.getOwnPropertyDescriptor(node, key)
        const wrapper = (...args: unknown[]) => {
          nesting++
          try {
            const result = Reflect.apply(original, node, args)
            const list = key === "createListRenderable" ? result : args[0]
            const token = (key === "createListRenderable" ? args[0] : args[1]) as { items?: { task?: boolean; checked?: boolean }[] }
            if (result && list instanceof BoxRenderable) {
              list.getChildren().forEach((row, index) => {
                const marker = row.getChildren()[0]
                if (!(marker instanceof TextRenderable)) return
                const item = token.items?.[index]
                if (item?.task) tasks.set(marker, item.checked === true)
                else tasks.delete(marker)
              })
              if (nesting === 1 && node.conceal) styleLists(list)
            }
            return result
          } finally {
            nesting--
          }
        }
        Reflect.set(node, key, wrapper)
        return () => {
          if (Reflect.get(node, key) !== wrapper) return
          if (descriptor) Object.defineProperty(node, key, descriptor)
          else Reflect.deleteProperty(node, key)
        }
      })
      return () => restore.forEach(undo => undo())
    }

    function restore() {
      for (const [node, saved] of attached) {
        saved.restoreBackgrounds()
        typography.detach(node)
        if (node.isDestroyed) continue
        saved.restoreLists?.()
        saved.restoreTables()
        saved.restoreFences()
        saved.restorePage()
        // Access is guarded by runtime feature detection for OpenTUI 0.8/0.9.
        Reflect.set(node, saved.key, saved.original)
        if (saved.mode !== undefined) Reflect.set(node, "internalBlockMode", saved.mode)
      }
      attached.clear()
      for (const [node, saved] of nativeHeadings) if (!node.isDestroyed) {
        Reflect.set(node, "width", saved.width)
        Reflect.set(node, "marginLeft", saved.left)
        Reflect.set(node, "marginRight", saved.right)
      }
      nativeHeadings.clear()
      tables.restore()
      for (const quote of quotes) if (!quote.isDestroyed) {
        quote.width = "100%"
        quote.marginLeft = 0
        quote.marginRight = 0
      }
      quotes.clear()
      raster.clear()
    }
    function scan(node: Renderable) {
      if (node.isDestroyed) return
      if (node instanceof MarkdownRenderable) {
        typography.apply(node)
        if (!attached.has(node)) {
          const key = "renderBlock" in node ? "renderBlock" : "renderNode" in node ? "renderNode" : undefined
          if (!key) { failure = "This OpenTUI version has no custom Markdown block renderer."; return }
          const original = Reflect.get(node, key)
          const restorePage = attachPage(node)
          const restoreLists = attachLists(node)
          const restoreTables = tables.attach(node)
          const restoreBackgrounds = attachBlockBackgrounds(node, quotes, codePanels)
          const restoreFences = attachFenceReuse(node, panels, (code, token, apply) => {
            // Format before assigning the native buffer, avoiding two text
            // replacements/highlight invalidations for each JSON update.
            apply(code.filetype === "json" ? { ...token, text: prettyJSON(token.text) } : token)
            fences.reused++
          }, () => reusableDefault)
          const wrapper = (block: { index?: number; kind?: string; type?: string; level?: number; depth?: number; text: string; lang?: string; tokens?: { text?: string; tokens?: unknown[] }[] },
            render: { defaultRender: () => Renderable | null; conceal: boolean }) => {
            if (!enabled || !render.conceal) return original?.(block, render)
            const kind = block.kind ?? block.type
            if (kind === "code") {
              // An arbitrary callback must receive a fresh default: it may
              // conditionally change properties the native updater never resets.
              // Only md's own defaults opt into borrowing an existing buffer.
              const custom = original?.(block, render)
              return custom ? codePanel(custom, block) : codePanel(defaultCode(render), block, true)
            }
            if (kind === "table") {
              const table = original?.(block, render) ?? render.defaultRender()
              if (table instanceof TextTableRenderable) tables.decorate(table)
              return table
            }
            if (kind === "list") {
              const list = original?.(block, render) ?? render.defaultRender()
              if (list && !restoreLists) styleLists(list)
              return list
            }
            if (kind === "quote" || kind === "blockquote") {
              const quote = original?.(block, render) ?? render.defaultRender()
              if (quote instanceof BoxRenderable) {
                quote.border = ["left"]
                quote.borderStyle = "single"
                quote.borderColor = context.theme.markdown.blockQuote
                quote.backgroundColor = context.theme.background.raised.base
                quote.shouldFill = true
                quote.width = "auto"
                quote.marginLeft = 4
                quote.marginRight = 8
                quote.paddingLeft = 2
                quote.paddingRight = 1
                quote.paddingY = 1
                quotes.add(quote)
                if (!restoreLists) styleLists(quote)
              }
              return quote
            }
            if (kind !== "heading") return original?.(block, render)
            if (!supported()) {
              const heading = original?.(block, render)
              if (heading) styleNativeHeading(heading)
              return heading
            }
            // Old marked tokens contain Markdown markers; the newer parser's
            // block.text is already display text. Use nested token text on 0.8.
            const plain = (tokens: { text?: string; tokens?: unknown[] }[]): string =>
              tokens.map(token => token.tokens ? plain(token.tokens as typeof tokens) : token.text ?? "").join("")
            const text = block.tokens ? plain(block.tokens) : block.text
            const level = block.level ?? block.depth ?? 1
            // OpenTUI 0.9 calls the block hook for each streamed token and when
            // streaming starts/ends. Keep our mounted heading and image alive.
            const index = block.index ?? -1
            const blocks = index >= 0 ? node.blocks : undefined
            const previous = blocks?.[index]?.renderable
            if (previous instanceof Heading && !previous.isDestroyed && previous.replace(text, level, render.defaultRender)) {
              return previous
            }
            return new Heading(node, text, level, render.defaultRender,
              blocks?.[index - 1]?.renderable instanceof Heading)
          }
          const mode = "internalBlockMode" in node ? Reflect.get(node, "internalBlockMode") : undefined
          attached.set(node, { key, original, wrapper, mode, restoreLists, restoreTables, restoreFences, restoreBackgrounds, restorePage })
          if (mode !== undefined) Reflect.set(node, "internalBlockMode", "top-level")
          Reflect.set(node, key, wrapper)
        }
        return
      }
      for (const child of node.getChildren()) scan(child)
    }
    const frame = async () => {
      if (stopped || !enabled) return
      scans++
      const appearance = appearanceFor(context.themeMode)
      tables.palette(appearance, context.theme.background.base)
      typography.palette({ text: context.theme.markdown.text, code: appearance.code, heading: appearance.heading,
        codeBackground: context.theme.background.raised.high, link: context.theme.markdown.link })
      for (const node of attached.keys()) if (node.isDestroyed) {
        typography.detach(node)
        attached.delete(node)
      }
      for (const node of quotes) if (node.isDestroyed) quotes.delete(node)
      scan(renderer.root)
      for (const node of attached.keys()) if (!node.isDestroyed) updatePage(node)
      for (const heading of headings) heading.update()
    }
    const diagnostics = () => ({
      plugin: "md", enabled, supported: !!supported(), attached: attached.size, headings: headings.size,
      raster: raster.stats, scans, failure, fontFamilies, lists, fences, typography: typography.stats, tables: tables.stats,
      headingColor: color(),
      api: Object.getOwnPropertyNames(MarkdownRenderable.prototype),
      resolution: renderer.resolution,
      selection: renderer.getSelection()?.getSelectedText() ?? "",
      quotes: [...quotes].map(node => ({ x: node.x, y: node.y, width: node.width, height: node.height,
        border: node.border, background: rgbToHex(node.backgroundColor), padding: pagePadding(node),
        margin: { left: node.getMargin(Yoga.Edge.Left).value, right: node.getMargin(Yoga.Edge.Right).value },
        host: node.parent && pageContentBox(node.parent) })),
      pages: [...attached.keys()].filter(node => !node.isDestroyed).map(node => {
        const first = node.getChildren()[0]
        const host = node.parent
        return { x: node.x, y: node.y, width: node.width, height: node.height, padding: pagePadding(node),
          first: first && { x: first.x, y: first.y, width: first.width, height: first.height, heading: first instanceof Heading },
          host: host && { x: host.x, width: host.width } }
      }),
      nodes: [...headings].map(node => ({ x: node.x, y: node.y, width: node.width, height: node.height,
        host: node.parent && pageContentBox(node.parent), image: node.inspect() })),
    })
    const dump = () => {
      if (typeof context.options.diagnostics === "string") writeFileSync(context.options.diagnostics, JSON.stringify(diagnostics()))
    }
    renderer.setFrameCallback(frame)
    renderer.on("frame", dump)
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "md.toggle", title: "Toggle Markdown styling (md)", group: "Appearance",
        palette: true, slash: { name: "md", arguments: true },
        run: async (input?: string) => {
          const value = input?.trim()
          if (value === "status") {
            context.ui.toast.show({ message: `md ${enabled ? "on" : "off"} · ${supported() ? "large" : "native"} headings · ${fontFamilies.join(", ") || "monospace"} · ${raster.stats.renders} rasterized · ${failure || "ready"}` })
            dump()
            return
          }
          if (value && value !== "on" && value !== "off") {
            context.ui.toast.show({ message: "Use /md, /md on, /md off, or /md status." })
            return
          }
          const next = value === "on" ? true : value === "off" ? false : !enabled
          const request = ++fontRequest
          if (next && supported()) {
            const families = await terminalFont()
            if (stopped || request !== fontRequest) return
            if (families) fontFamilies = families
          }
          if (next !== enabled) {
            enabled = next
            restore()
          }
          context.ui.toast.show({ message: enabled
            ? "md on · Markdown styling enabled"
            : "md off · native Markdown restored" })
          renderer.requestRender()
          dump()
        },
      }],
    }))
    dump()
    return () => {
      stopped = true
      unregisterCode.forEach(unregister => unregister())
      renderer.removeFrameCallback(frame)
      renderer.off("frame", dump)
      restore()
    }
  },
})
