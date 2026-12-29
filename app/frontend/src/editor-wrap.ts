import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

const LONG_LINE = 32 * 1024;
// Keep the temporary spacer within the scroll range of desktop webviews.
const MAX_SPACER = 6_000_000;

/** Before the first wrapped measurement, a horizontal placeholder in a
 * long line can collapse its estimated height to one or two rows. The
 * following measurement would lay out the entire record. Reserve vertical
 * space for just that first pass, then let the editor size its own gaps. */
const initialHeight = ViewPlugin.fromClass(class {
  pending = true;
  decorations = Decoration.none;

  constructor(view: EditorView) {
    this.reserve(view);
  }

  reserve(view: EditorView) {
    const spans = [];
    for (const block of view.viewportLineBlocks) {
      if (block.length < LONG_LINE) continue;
      const line = view.state.doc.lineAt(block.from);
      if (line.from !== block.from || line.length < LONG_LINE) continue;
      // Use the initial height estimate when available. Toggling wrap on
      // an existing view starts with single-row, unwrapped measurements.
      // Estimate 70 columns while layout is unavailable. Never read the
      // DOM from this write phase, especially for an inactive tab.
      const estimate = line.length / 70 * view.defaultLineHeight;
      const height = Math.min(MAX_SPACER, Math.max(block.height, estimate));
      spans.push(Decoration.line({ attributes: { style: `min-height:${Math.round(height)}px` } }).range(block.from));
    }
    this.decorations = Decoration.set(spans);
  }

  update(update: ViewUpdate) {
    if (!this.pending) return;
    if (update.view.inView && !update.transactions.length && update.geometryChanged) {
      this.pending = false;
      this.decorations = Decoration.none;
    } else if (update.docChanged || update.viewportChanged) this.reserve(update.view);
  }
}, { decorations: plugin => plugin.decorations });

export const editorWrap = [EditorView.lineWrapping, initialHeight];
