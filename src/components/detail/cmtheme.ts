import { keymap } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

export function cmSearch(): Extension {
  return [search({ top: true }), keymap.of(searchKeymap)];
}

export function cmTheme(): Extension {
  const highlight = HighlightStyle.define([
    { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], class: "cm-yaml-key" },
    { tag: [t.string, t.special(t.string)], class: "cm-yaml-string" },
    { tag: [t.number, t.integer, t.float], class: "cm-yaml-number" },
    { tag: [t.bool, t.null, t.atom, t.keyword], class: "cm-yaml-literal" },
    { tag: [t.comment, t.lineComment], class: "cm-yaml-comment" },
    { tag: [t.punctuation, t.separator, t.bracket], class: "cm-yaml-punctuation" },
  ]);
  return syntaxHighlighting(highlight);
}
