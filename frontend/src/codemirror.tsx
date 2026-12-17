/** The editor itself. Loaded only when a page shows one (see codeEditor.tsx): it is as large as the rest of the app. */
import { useEffect, useRef } from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { yaml } from '@codemirror/lang-yaml';
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  StreamLanguage,
  syntaxHighlighting
} from '@codemirror/language';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { unifiedMergeView } from '@codemirror/merge';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Annotation, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder
} from '@codemirror/view';
import { tags } from '@lezer/highlight';

export type Language = 'yaml' | 'env';

const theme = EditorView.theme(
  {
    '&': { color: '#e2e8f0', backgroundColor: '#020617', height: '100%' },
    '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.55' },
    '.cm-content': { caretColor: '#22d3ee', padding: '8px 0' },
    '.cm-cursor': { borderLeftColor: '#22d3ee' },
    '&.cm-focused': { outline: 'none' },
    '.cm-gutters': { backgroundColor: '#020617', color: '#475569', border: 'none' },
    '.cm-activeLine': { backgroundColor: '#1e293b55' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#94a3b8' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
      backgroundColor: '#155e7599'
    },
    '.cm-selectionMatch': { backgroundColor: '#33415599' },
    '.cm-searchMatch': { backgroundColor: '#a1620766' },
    '.cm-searchMatch-selected': { backgroundColor: '#ca8a04aa' },
    '.cm-placeholder': { color: '#475569' },
    '.cm-panels': { backgroundColor: '#0f172a', color: '#e2e8f0' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid #1e293b' },
    '.cm-textfield': { backgroundColor: '#020617', border: '1px solid #334155', fontSize: 'inherit' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: '#1e293b', border: '1px solid #334155' },
    // Differences
    '.cm-changedLine': { backgroundColor: '#10b98118 !important' },
    '.cm-changedText': { background: '#10b98140 !important' },
    '.cm-deletedChunk': { backgroundColor: '#f43f5e18' },
    '.cm-deletedChunk .cm-deletedText': { background: '#f43f5e40' },
    '.cm-changedLineGutter': { background: '#10b981' },
    '.cm-deletedLineGutter': { background: '#f43f5e' },
    '.cm-collapsedLines': { background: '#0f172a', color: '#64748b', padding: '4px 8px' }
  },
  { dark: true }
);

const colors = HighlightStyle.define([
  {
    tag: [tags.propertyName, tags.definition(tags.propertyName), tags.definition(tags.variableName)],
    color: '#67e8f9'
  },
  { tag: [tags.string, tags.quote], color: '#86efac' },
  { tag: [tags.number, tags.bool, tags.null, tags.keyword], color: '#fcd34d' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: [tags.labelName, tags.typeName, tags.meta], color: '#c4b5fd' },
  { tag: [tags.punctuation, tags.separator, tags.squareBracket, tags.brace], color: '#94a3b8' },
  { tag: tags.invalid, color: '#fda4af' }
]);

const languages: Record<Language, () => Extension> = {
  yaml: () => yaml(),
  env: () => StreamLanguage.define(properties)
};

const base = (language: Language): Extension[] => [
  lineNumbers(),
  languages[language](),
  syntaxHighlighting(colors),
  theme
];

/** Marks a value that was set, not typed. */
const fromOutside = Annotation.define<boolean>();

export interface EditorProps {
  value: string;
  onChange: (value: string) => void;
  language: Language;
  /** For screen readers. */
  label: string;
  hint?: string;
}

export function Editor({ value, onChange, language, label, hint }: EditorProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;

  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          ...base(language),
          history(),
          drawSelection(),
          indentUnit.of('  '),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          highlightSelectionMatches(),
          search({ top: true }),
          hint ? placeholder(hint) : [],
          // Esc, then Tab leaves the editor by keyboard.
          keymap.of([...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap]),
          EditorView.contentAttributes.of({ 'aria-label': label, autocapitalize: 'off', spellcheck: 'false' }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !u.transactions.some((t) => t.annotation(fromOutside)))
              changed.current(u.state.doc.toString());
          })
        ]
      })
    });
    view.current = v;
    return () => {
      view.current = null;
      v.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- made once; a new value is taken over below
  }, [language]);

  // A value from outside (loaded, reloaded), not one that was just typed here.
  useEffect(() => {
    const v = view.current;
    // The editor has one kind of line break.
    if (!v || v.state.doc.toString() === value.replace(/\r\n?/g, '\n')) return;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value }, annotations: fromOutside.of(true) });
  }, [value]);

  return <div ref={host} className="h-full" />;
}

/** What changed from `before` to `after`, in one column so that it fits phones; unchanged parts are folded. */
export function Diff({ before, after, language }: { before: string; after: string; language: Language }) {
  const host = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: after,
        extensions: [
          ...base(language),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.lineWrapping,
          unifiedMergeView({
            original: before,
            mergeControls: false,
            highlightChanges: true,
            collapseUnchanged: { margin: 3, minSize: 5 }
          })
        ]
      })
    });
    return () => v.destroy();
  }, [before, after, language]);
  return <div ref={host} />;
}
