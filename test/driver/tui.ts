// Test-only fixture driver: edits the disposable session's mounted widget,
// never server data, to exercise the real Markdown streaming renderer.
import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, CodeRenderable, MarkdownRenderable, ScrollBoxRenderable, TextRenderable, TextTableRenderable, rgbToHex, type OptimizedBuffer } from "@opentui/core"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { pageContentBox } from "../../page.mjs"
export default Plugin.define({
  id: "md-stream-test",
  setup(context) {
    let timer: ReturnType<typeof setInterval> | undefined
    const capabilities = Object.getOwnPropertyDescriptor(context.renderer, "capabilities")
    let painted: { text: string; fg: string; bg: string; attributes: number }[][] = []
    let recordedAPI = false
    const instances = new WeakMap<object, number>()
    let nextInstance = 0
    const instance = (node: object) => {
      if (!instances.has(node)) instances.set(node, ++nextInstance)
      return instances.get(node)
    }
    const fenceHistory: unknown[] = []
    let headingHistory: unknown[] | undefined
    let headingNode: MarkdownRenderable | undefined
    let headingTick = -1
    let foreignCalls = 0
    let foreignWidget: TextRenderable | undefined
    const unregisterForeign = context.markdown.registerCodeBlockRenderer("md-test-custom", (block, render) => {
      foreignCalls++
      if (!block.text.includes("FENCE_FOREIGN_WIDGET")) {
        const code = render.defaultRender()
        if (code instanceof CodeRenderable && !block.text.includes("UPDATED")) code.wrapMode = "none"
        return code
      }
      foreignWidget = new TextRenderable(context.renderer, { content: block.text })
      return foreignWidget
    })
    const capture = (buffer: OptimizedBuffer) => {
      painted = buffer.getSpanLines().map(line => line.spans.map(span => ({
        text: span.text, fg: rgbToHex(span.fg), bg: rgbToHex(span.bg), attributes: span.attributes,
      })))
      // Capture the layout that was actually painted, before async output can
      // accept another stream chunk and expose the next frame's pending tree.
      recordHeadings()
    }
    context.renderer.addPostProcessFn(capture)
    const reportErrors = (run: (input?: string) => void) => (input?: string) => {
      try { return run(input) }
      catch (error) {
        snapshot(context.options.ready + ".error.json", JSON.stringify({
          command: input, error: String(error), stack: error instanceof Error ? error.stack : "",
        }))
        throw error
      }
    }
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "md-stream-test.run", title: "Fixture streaming", slash: { name: "md-test", arguments: true },
        run: reportErrors((input?: string) => {
          function find(node) {
            if (node instanceof MarkdownRenderable && node.content.includes("NATIVE_BODY_SENTINEL")) return node
            for (const child of node.getChildren()) {
              const value = find(child)
              if (value) return value
            }
          }
          const node = find(context.renderer.root)
          if (!node) throw new Error("Fixture Markdown missing")
          if (input?.trim() === "heading-bottom") {
            let scroll = node.parent
            while (scroll && !(scroll instanceof ScrollBoxRenderable)) scroll = scroll.parent
            if (scroll instanceof ScrollBoxRenderable) scroll.scrollTo(Infinity)
            return
          }
          if (input?.trim() === "heading-stop") {
            headingNode = undefined
            return
          }
          if (input?.trim() === "heading-stream") {
            headingHistory = []
            headingNode = node
            headingTick = 0
            recordHeadings()
            node.streaming = true
            const chunks = [
              ...Array.from({ length: 12 }, () => " word"),
              "\n\n# STREAM_HEADING", " with", " a", " large", " title", " that", " keeps",
              " growing", " and", " eventually", " wraps", " onto", " another", " line",
              "\n\n## STREAM_SUBTITLE", " remains", " grouped",
              "\n\n### STREAM_DETAIL", " stays", " grouped",
              "\n\nSTREAM_AFTER",
              ...Array.from({ length: 16 }, () => " more native text"),
            ]
            clearInterval(timer)
            timer = setInterval(() => {
              const chunk = chunks[headingTick++]
              if (chunk !== undefined) node.content += chunk
              else {
                node.streaming = false
                clearInterval(timer)
              }
            }, 90)
            return
          }
          if (input?.trim() === "native") {
            // Exercise the same plugin on a terminal without image support.
            Object.defineProperty(context.renderer, "capabilities", {
              configurable: true,
              value: { ...context.renderer.capabilities, kitty_graphics: false, image_protocol: "blocks" },
            })
            return
          }
          if (input?.trim() === "fences") {
            node.content = readFileSync(new URL("../fences.md", import.meta.url), "utf8")
            return
          }
          if (input?.trim() === "foreign-start") {
            node.streaming = true
            node.content = "NATIVE_BODY_SENTINEL\n\n```md-test-custom\nFENCE_FOREIGN_DEFAULT\n"
            return
          }
          if (input?.trim() === "foreign-widget") {
            node.content = node.content.replace("FENCE_FOREIGN_DEFAULT", "FENCE_FOREIGN_WIDGET")
            return
          }
          if (input?.trim() === "foreign-default") {
            node.content = node.content.replace("FENCE_FOREIGN_WIDGET", "FENCE_FOREIGN_DEFAULT")
            return
          }
          if (input?.trim() === "foreign-update") {
            node.content = node.content.replace("FENCE_FOREIGN_DEFAULT", "FENCE_FOREIGN_DEFAULT_UPDATED")
            return
          }
          if (input?.trim() === "fence-js") {
            node.streaming = true
            node.content = "NATIVE_BODY_SENTINEL\n\n```javascript\nFENCE_JS_STREAM\n"
            return
          }
          if (input?.trim() === "fence-js-update") {
            node.content += "// streamed syntax stays native\n"
            return
          }
          if (input?.trim() === "visibility") {
            const results: unknown[] = []
            const inspect = (phase: string) => {
              const markdown: unknown[] = []
              function visit(child, visible = true) {
                visible &&= child.visible !== false
                if (child instanceof MarkdownRenderable) markdown.push({
                  content: child.content.slice(0, 120), visible: child.visible, ancestorsVisible: visible,
                  x: child.x, y: child.y, width: child.width, height: child.height,
                })
                for (const nested of child.getChildren()) visit(nested, visible)
              }
              visit(context.renderer.root)
              results.push({ phase, markdown, tabs: context.ui.tabs.list(),
                focusedRenderable: context.renderer.currentFocusedRenderable?.constructor.name,
                terminalFocusState: Reflect.get(context.renderer, "_terminalFocusState"),
              })
              snapshot(context.options.ready + ".visibility.json", JSON.stringify({
                enabled: context.ui.tabs.enabled(), results,
              }))
            }
            inspect("original")
            if (!context.ui.tabs.enabled()) return
            // Both IDs belong to this test, never an existing user client.
            context.ui.tabs.open(String(context.options.otherSession))
            context.ui.tabs.focus(String(context.options.otherSession))
            setTimeout(() => {
              inspect("other")
              context.ui.tabs.focus(String(context.options.fixtureSession))
              setTimeout(() => inspect("restored"), 500)
            }, 500)
            return
          }
          if (input?.trim() === "fence-append") {
            node.streaming = true
            node.content += "\n\n```text\nFENCE_STREAM\n"
            return
          }
          if (input?.trim() === "fence-chunk") {
            node.content += "  **stream stays literal**\n"
            return
          }
          if (input?.trim() === "fence-close") {
            node.content += "```\n"
            node.streaming = false
            return
          }
          if (input?.trim().split(/\s+/)[0] === "fence-only") {
            const language = input.trim().split(/\s+/)[1] ?? ""
            node.content = "```" + language + "\nNATIVE_BODY_SENTINEL FENCE_ONLY\n  **still literal**\n```"
            return
          }
          if (input?.trim() === "tables") {
            node.tableOptions = { ...node.tableOptions, style: "grid" }
            node.content = readFileSync(new URL("../tables.md", import.meta.url), "utf8")
            return
          }
          if (input?.trim() === "table-append") {
            node.streaming = true
            node.content += "| ROW_FIVE | STREAMED"
            timer = setInterval(() => {
              node.content += " | 5 |\n| ROW_SIX | Final row | 6 |\n"
              node.streaming = false
              clearInterval(timer)
            }, 30)
            return
          }
          if (input?.trim() === "table-header") {
            node.content = node.content.replace("| Name | Notes | Value |",
              "| Name | Notes with a deliberately long column title that wraps across several terminal lines and ends HEADER_END | Value |")
            return
          }
          if (input?.trim() === "inline") {
            node.content = readFileSync(new URL("../inline.md", import.meta.url), "utf8")
            return
          }
          if (input?.trim() === "inline-append") {
            node.streaming = true
            node.content += "\n\nINLINE_STREAM **STREAM_BOLD"
            timer = setInterval(() => {
              node.content += "** *STREAM_ITALIC* `STREAM_CODE` [STREAM_LINK](https://example.com).\n\n"
                + "> INLINE_STREAM_QUOTE **STREAM_QUOTE_BOLD** *STREAM_QUOTE_ITALIC* `STREAM_QUOTE_CODE`.\n"
              node.streaming = false
              clearInterval(timer)
            }, 30)
            return
          }
          if (input?.trim() === "lists") {
            node.content = readFileSync(new URL("../lists.md", import.meta.url), "utf8")
            return
          }
          if (input?.trim() === "list-append") {
            node.streaming = true
            node.content += "\n\n- STREAMED_BULLET"
            let count = 0
            timer = setInterval(() => {
              node.content += count++ === 0
                ? " stays native.\n- STREAMED_SECOND\n\n9. STREAMED_NINE"
                : " stays numbered.\n10. STREAMED_TEN\n"
              if (count === 2) {
                node.streaming = false
                clearInterval(timer)
              }
            }, 30)
            return
          }
          if (input?.trim() === "task-toggle") {
            node.content = node.content.replace("- [ ] TASK_OPEN", "- [x] TASK_OPEN")
            return
          }
          if (input?.trim() === "source" || input?.trim() === "conceal") {
            node.conceal = input.trim() === "conceal"
            return
          }
          if (input?.trim() === "separate") {
            node.content = node.content.replace("# Elegant OpenCode\n\n## Paired subtitle",
              "# Elegant OpenCode\n\nIntervening paragraph.\n\n## Paired subtitle")
            return
          }
          if (input?.trim() === "join") {
            node.content = node.content.replace("# Elegant OpenCode\n\nIntervening paragraph.\n\n## Paired subtitle",
              "# Elegant OpenCode\n\n## Paired subtitle")
            return
          }
          node.streaming = true
          let count = 0
          timer = setInterval(() => {
            node.content += count === 0 ? "\n\n## Streaming heading" : count < 8 ? ` ${count}`
              : count === 8 ? '\n\n```json\n{"streamed":'
              : count === 9 ? 'true,"number":9007199254740993}\n```\n'
              : count === 10 ? "\n\n> STREAM_QUOTE"
              : count === 11 ? " stays native.\n\n"
              : "\n\nStreaming native text."
            count++
            if (count === 20) {
              clearInterval(timer)
              node.streaming = false
            }
          }, 30)
        }),
      }],
    }))
    if (typeof context.options.ready === "string") writeFileSync(context.options.ready, "ready")
    // The external PTY test can read during a frame; publish complete snapshots.
    const snapshot = (path: string, value: string) => {
      writeFileSync(path + ".tmp", value)
      renameSync(path + ".tmp", path)
    }
    const recordHeadings = () => {
      const node = headingNode
      if (!node || node.isDestroyed || !headingHistory) return
      let scroll = node.parent
      while (scroll && !(scroll instanceof ScrollBoxRenderable)) scroll = scroll.parent
      headingHistory.push({
        tick: headingTick, streaming: node.streaming, length: node.content.length,
        y: node.y, height: node.height,
        scroll: scroll && { top: scroll.scrollTop, height: scroll.scrollHeight, viewport: scroll.height },
        headings: node.getChildren().filter(child => child.constructor.name === "Heading").map(child => ({
          instance: instance(child), text: Reflect.get(child, "text"),
          imageInstance: child.getChildren()[0] && instance(child.getChildren()[0]),
          x: child.x, y: child.y, width: child.width, height: child.height,
          host: child.parent && pageContentBox(child.parent),
          image: Reflect.get(child, "inspect")?.call(child),
        })),
      })
      snapshot(context.options.ready + ".heading-history.json", JSON.stringify(headingHistory))
    }
    const inspect = () => {
      if (typeof context.options.ready !== "string") return
      const codes: { content: string; height: number; filetype?: string; destroyed: boolean }[] = []
      const quotes: { content: string; x: number; y: number; width: number; height: number }[] = []
      const spacing: { top: number; following: number; stacked: boolean; inset: number }[] = []
      const listSpacing: { before?: number; after?: number; first: string }[] = []
      const inline: unknown[] = []
      const tables: unknown[] = []
      const fences: unknown[] = []
      const nativeHeadings: unknown[] = []
      const lists: { marker: string; x: number; textX: number; listX: number; y: number; width: number; body: { content: string; x: number; y: number; height: number }[] }[] = []
      function visit(node) {
        if (node instanceof CodeRenderable && node.content.includes("FENCE_")) {
          const box = node.parent
          const labels = child => child instanceof TextRenderable
            ? [child.chunks.map(chunk => chunk.text).join("")]
            : child.getChildren().flatMap(labels)
          fences.push({
            instance: instance(node),
            content: node.content, plainText: node.plainText, filetype: node.filetype, wrapMode: node.wrapMode,
            x: node.x, y: node.y, width: node.width, height: node.height, background: rgbToHex(node.bg),
            box: box && { id: box.id, type: box.constructor.name, x: box.x, y: box.y,
              width: box.width, height: box.height, marginTop: box.marginTop,
              container: box.parent && pageContentBox(box.parent),
              background: box instanceof BoxRenderable ? rgbToHex(box.backgroundColor) : undefined,
              labels: labels(box),
            },
            above: box.y > 0 ? painted[box.y - 1] : [],
            painted: painted.slice(Math.max(0, box.y), Math.max(0, box.y + box.height)),
          })
          if (node.content.includes("FENCE_STREAM") && (node.height > 0 || fenceHistory.length)) fenceHistory.push({
            instance: instance(node), panel: box.id, height: node.height, panelHeight: box.height,
            insetX: node.x - box.x, insetY: node.y - box.y,
          })
        }
        if (node instanceof CodeRenderable && node.content.includes("TABLE_HEADING")) {
          nativeHeadings.push(painted.slice(Math.max(0, node.y), Math.max(0, node.y + node.height)).flat())
        }
        if (node instanceof TextTableRenderable) {
          const measured = Reflect.get(node, "_layout")
          tables.push({ x: node.x, y: node.y, width: node.width, height: node.height,
            container: node.parent && pageContentBox(node.parent),
            rowOffsets: measured.rowOffsets, rowHeights: measured.rowHeights,
            columnOffsets: measured.columnOffsets, columnWidths: measured.columnWidths,
            padding: node.cellPaddingX, paddingY: node.cellPaddingY,
            borders: node.border && node.outerBorder && node.showBorders,
            borderColor: rgbToHex(node.borderColor),
            rows: node.content.map(row => row.map(cell => cell?.map(chunk => chunk.text).join("") ?? "")),
            painted: painted.slice(Math.max(0, node.y), Math.max(0, node.y + node.height)),
          })
        }
        if ((node instanceof CodeRenderable && node.filetype === "markdown" || node instanceof TextRenderable) && node.plainText.includes("INLINE_")) {
          inline.push({ content: node instanceof CodeRenderable ? node.content : node.plainText, plainText: node.plainText, x: node.x, y: node.y,
            chunks: painted.slice(Math.max(0, node.y), Math.max(0, node.y + node.height)).flat() })
        }
        if (node instanceof TextRenderable && node.id.endsWith("-marker")) {
          const row = node.parent
          const content = row?.getChildren()[1]
          if (content instanceof BoxRenderable) {
            const body: { content: string; x: number; y: number; height: number }[] = []
            function texts(child) {
              if (child instanceof CodeRenderable || child instanceof TextRenderable && !child.id.endsWith("-marker"))
                body.push({ content: child.plainText, x: child.x, y: child.y, height: child.height })
              for (const nested of child.getChildren()) texts(nested)
            }
            texts(content)
            const list = row.parent
            lists.push({ marker: node.chunks.map(chunk => chunk.text).join(""), x: node.x,
              textX: content.x, listX: list.x, listWidth: list.width,
              container: list.parent && pageContentBox(list.parent), y: node.y, width: node.width, body })
          }
        }
        if (node instanceof MarkdownRenderable) {
          if (!recordedAPI) {
            snapshot(context.options.ready + ".native-api.json", JSON.stringify(Object.fromEntries(
              ["updateTopLevelBlocks", "buildTopLevelRenderBlocks", "syncTopLevelBlockState",
                "applyCodeBlockRenderable", "createTopLevelRenderable", "createTopLevelCustomRenderable",
                "renderCustomNode"].map(key => [key, String(Reflect.get(node, key))]))))
            recordedAPI = true
          }
          const children = node.getChildren()
          children.forEach((child, index) => {
            const next = children[index + 1]
            const rows = child.getChildren()
            const marker = rows[0]?.getChildren()[0]
            if (marker instanceof TextRenderable && marker.id.endsWith("-marker")) {
              const previous = children[index - 1]
              const last = rows[rows.length - 1]
              listSpacing.push({
                before: previous ? rows[0].y - previous.y - previous.height : undefined,
                after: next ? next.y - last.y - last.height : undefined,
                first: marker.chunks.map(chunk => chunk.text).join(""),
              })
            }
            if (child.constructor.name === "Heading" && next)
              spacing.push({ top: child.marginTop, following: next.y - child.y - child.height,
                stacked: children[index - 1]?.constructor.name === "Heading",
                inset: child.getChildren()[0]?.y - child.y })
          })
        }
        if (node instanceof CodeRenderable && node.filetype === "json")
          codes.push({ content: node.content, height: node.height, filetype: node.filetype, destroyed: node.isDestroyed })
        if ((node instanceof CodeRenderable || node instanceof TextRenderable) && /QUOTED_TEXT|STREAM_QUOTE/.test(node.plainText))
          quotes.push({ content: node.plainText, x: node.x, y: node.y, width: node.width, height: node.height })
        for (const child of node.getChildren()) visit(child)
      }
      visit(context.renderer.root)
      snapshot(context.options.ready + ".json", JSON.stringify(codes))
      snapshot(context.options.ready + ".quotes.json", JSON.stringify(quotes))
      snapshot(context.options.ready + ".spacing.json", JSON.stringify(spacing))
      snapshot(context.options.ready + ".lists.json", JSON.stringify(lists))
      snapshot(context.options.ready + ".list-spacing.json", JSON.stringify(listSpacing))
      snapshot(context.options.ready + ".tables.json", JSON.stringify({
        tables, nativeHeadings, background: rgbToHex(context.theme.background.base),
      }))
      snapshot(context.options.ready + ".fences.json", JSON.stringify({
        fences, history: fenceHistory, background: rgbToHex(context.theme.background.raised.base),
        titleBackground: rgbToHex(context.theme.background.raised.high),
      }))
      snapshot(context.options.ready + ".foreign.json", JSON.stringify({
        calls: foreignCalls, live: foreignWidget ? !foreignWidget.isDestroyed : false,
        content: foreignWidget && !foreignWidget.isDestroyed ? foreignWidget.chunks.map(chunk => chunk.text).join("") : "",
      }))
      snapshot(context.options.ready + ".inline.json", JSON.stringify({
        palette: { text: rgbToHex(context.theme.markdown.text), codeBackground: rgbToHex(context.theme.background.raised.high),
          quoteBackground: rgbToHex(context.theme.background.raised.base),
          background: rgbToHex(context.theme.background.base),
          link: rgbToHex(context.theme.markdown.link) },
        nodes: inline,
      }))
    }
    context.renderer.on("frame", inspect)
    return () => {
      clearInterval(timer)
      unregisterForeign()
      if (capabilities) Object.defineProperty(context.renderer, "capabilities", capabilities)
      else Reflect.deleteProperty(context.renderer, "capabilities")
      context.renderer.removePostProcessFn(capture)
      context.renderer.off("frame", inspect)
    }
  },
})
