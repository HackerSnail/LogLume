//! Standalone CodeMirror 6 editor for the Harmony entry. Reuses the desktop
//! language catalog and syntax highlighter without importing the Tauri IPC layer.

import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers, rectangularSelection,
} from "@codemirror/view";
import {
  defaultKeymap, history, historyKeymap, indentWithTab, redo, redoDepth, undo, undoDepth,
} from "@codemirror/commands";
import {
  bracketMatching, defaultHighlightStyle, foldGutter, foldKeymap,
  indentOnInput, syntaxHighlighting,
} from "@codemirror/language";
import { SearchCursor, highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { autoModeIdForPath, resolveLanguage } from "../language";

export interface CursorState {
  line: number;
  col: number;
  lines: number;
  selected: number;
}

export interface EditorOptions {
  parent: HTMLElement;
  onChange: (text: string, dirty: boolean) => void;
  onCursor: (state: CursorState) => void;
  readOnly?: boolean;
  wrap?: boolean;
}

const language = new Compartment();
const readOnlyComp = new Compartment();
const editableComp = new Compartment();
const wrapComp = new Compartment();

function syntaxTheme(): Extension {
  return syntaxHighlighting(defaultHighlightStyle, { fallback: true });
}

export class HarmonyEditor {
  readonly view: EditorView;
  private readonly onChange: EditorOptions["onChange"];
  private readonly onCursor: EditorOptions["onCursor"];
  private wrap: boolean;
  private savedText: string | null = "";
  private languageGen = 0;
  private destroyed = false;
  private loading = false;
  private readonly baseExtensions: Extension[];

  constructor(opts: EditorOptions) {
    this.onChange = opts.onChange;
    this.onCursor = opts.onCursor;
    const readOnly = opts.readOnly ?? false;
    this.wrap = opts.wrap ?? false;
    this.baseExtensions = [
      lineNumbers(),
      highlightActiveLine(),
      drawSelection(),
      rectangularSelection(),
      history(),
      bracketMatching(),
      indentOnInput(),
      foldGutter(),
      syntaxTheme(),
      highlightSelectionMatches(),
      language.of([]),
      wrapComp.of(this.wrap ? EditorView.lineWrapping : []),
      keymap.of([
        ...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap, indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (this.loading) return;
        if (update.docChanged) {
          this.onChange(update.state.doc.toString(), this.isDirty());
        }
        if (update.docChanged || update.selectionSet) this.reportCursor();
      }),
    ];
    this.view = new EditorView({
      parent: opts.parent,
      state: EditorState.create({
        doc: "",
        extensions: [
          ...this.baseExtensions,
          readOnlyComp.of(EditorState.readOnly.of(readOnly)),
          editableComp.of(EditorView.editable.of(!readOnly)),
        ],
      }),
    });
  }

  /** Load a new document; resets undo history and the saved baseline.
   *  CodeMirror stores LF internally, so normalize the baseline to match.
   *  `initiallyDirty` is used for recovered drafts that have no saved file. */
  setDocument(text: string, path: string, readOnly: boolean, initiallyDirty = false): void {
    const normalized = text.replace(/\r\n|\r/g, "\n");
    this.savedText = initiallyDirty ? null : normalized;
    this.loading = true;
    try {
      this.view.setState(EditorState.create({
        doc: normalized,
        selection: EditorSelection.cursor(0),
        extensions: [
          ...this.baseExtensions,
          readOnlyComp.of(EditorState.readOnly.of(readOnly)),
          editableComp.of(EditorView.editable.of(!readOnly)),
        ],
      }));
    } finally {
      this.loading = false;
    }
    if (initiallyDirty) this.onChange(normalized, true);
    void this.loadLanguage(path);
    this.reportCursor();
  }

  /** Replace content while keeping the document's saved baseline. */
  setText(text: string): void {
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: text.replace(/\r\n|\r/g, "\n") },
    });
  }

  private async loadLanguage(path: string): Promise<void> {
    const gen = ++this.languageGen;
    try {
      const support = await resolveLanguage(autoModeIdForPath(path));
      if (this.destroyed || gen !== this.languageGen) return;
      this.view.dispatch({ effects: language.reconfigure(support ? [support] : []) });
    } catch {
      // Missing grammar never blocks editing.
    }
  }

  getText(): string {
    return this.view.state.doc.toString();
  }

  isDirty(): boolean {
    return !this.view.state.readOnly && this.savedText !== this.getText();
  }

  markSaved(): void {
    this.savedText = this.getText();
  }

  setWrap(on: boolean): void {
    this.wrap = on;
    this.view.dispatch({ effects: wrapComp.reconfigure(on ? EditorView.lineWrapping : []) });
  }

  isWrap(): boolean {
    return this.wrap;
  }

  canUndo(): boolean {
    return undoDepth(this.view.state) > 0;
  }

  canRedo(): boolean {
    return redoDepth(this.view.state) > 0;
  }

  undo(): void {
    if (!this.view.state.readOnly) undo(this.view);
  }

  redo(): void {
    if (!this.view.state.readOnly) redo(this.view);
  }

  focus(): void {
    this.view.focus();
  }

  /** Select the next/previous match of `query` in the current document/segment. */
  find(query: string, caseSensitive: boolean, backwards: boolean): boolean {
    const state = this.view.state;
    if (!query) return false;
    const norm = caseSensitive ? undefined : (s: string) => s.toLowerCase();
    const from = backwards ? 0 : state.selection.main.to;
    const to = backwards ? state.selection.main.from : state.doc.length;
    const cursor = new SearchCursor(state.doc, query, from, to, norm);
    let hit: { from: number; to: number } | null = null;
    while (!cursor.next().done) {
      if (!backwards) { hit = cursor.value; break; }
      hit = cursor.value;
    }
    if (!hit) {
      const all = new SearchCursor(state.doc, query, 0, state.doc.length, norm);
      if (backwards) {
        while (!all.next().done) hit = all.value;
      } else if (!all.next().done) {
        hit = all.value;
      }
    }
    if (!hit) return false;
    this.selectMatch(hit.from, hit.to);
    return true;
  }

  private selectMatch(from: number, to: number): void {
    this.view.dispatch({
      selection: EditorSelection.range(from, to),
      scrollIntoView: true,
    });
    this.view.focus();
  }

  replaceSelection(query: string, caseSensitive: boolean, replacement: string): boolean;
  replaceSelection(replacement: string): boolean;
  replaceSelection(queryOrReplacement: string, caseSensitiveOrReplacement?: boolean, replacementArg?: string): boolean {
    if (this.view.state.readOnly) return false;
    const sel = this.view.state.selection.main;
    if (sel.empty) return false;
    const legacy = replacementArg === undefined;
    const query = legacy ? "" : queryOrReplacement;
    const caseSensitive = legacy ? true : Boolean(caseSensitiveOrReplacement);
    const replacement = legacy ? queryOrReplacement : replacementArg;
    if (!legacy) {
      const selected = this.view.state.sliceDoc(sel.from, sel.to);
      const matches = caseSensitive ? selected === query : selected.toLocaleLowerCase() === query.toLocaleLowerCase();
      if (!matches) return false;
    }
    this.view.dispatch({ changes: { from: sel.from, to: sel.to, insert: replacement } });
    return true;
  }

  replaceAll(query: string, replacement: string, caseSensitive: boolean): number {
    if (this.view.state.readOnly || !query) return 0;
    const norm = caseSensitive ? undefined : (s: string) => s.toLowerCase();
    const cursor = new SearchCursor(this.view.state.doc, query, 0, this.view.state.doc.length, norm);
    const changes: { from: number; to: number; insert: string }[] = [];
    while (!cursor.next().done) {
      const { from, to } = cursor.value;
      changes.push({ from, to, insert: replacement });
    }
    if (!changes.length) return 0;
    this.view.dispatch({ changes });
    return changes.length;
  }

  reportCursor(): void {
    const state = this.view.state;
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    this.onCursor({
      line: line.number,
      col: head - line.from + 1,
      lines: state.doc.lines,
      selected: state.selection.main.from === state.selection.main.to
        ? 0 : Math.abs(state.selection.main.to - state.selection.main.from),
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.view.destroy();
  }
}
