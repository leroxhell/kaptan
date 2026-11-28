import { useCallback, useMemo, useRef, useState, type CSSProperties } from "react";
import CodeMirror, { type ReactCodeMirrorProps } from "@uiw/react-codemirror";
import type { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { useFindScope } from "../../lib/findScope";
import { yaml as yamlLang } from "@codemirror/lang-yaml";
import { cmSearch, cmTheme } from "./cmtheme";

type Props = Omit<ReactCodeMirrorProps, "extensions" | "theme"> & {
  search?: boolean;
};

export function YamlEditor({ search = true, height = "100%", style, className, basicSetup, onChange, onUpdate, onCreateEditor, ...props }: Props) {
  const extensions = useMemo(() => (search ? [yamlLang(), cmSearch()] : [yamlLang()]), [search]);
  const editorStyle: CSSProperties = { ...style, height: style?.height ?? height };

  const stableSetup = useMemo(() => basicSetup, [JSON.stringify(basicSetup)]);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const updateRef = useRef(onUpdate);
  updateRef.current = onUpdate;
  const stableChange = useCallback<NonNullable<Props["onChange"]>>((value, update) => changeRef.current?.(value, update), []);
  const stableUpdate = useCallback<NonNullable<Props["onUpdate"]>>((update) => updateRef.current?.(update), []);

  const [view, setView] = useState<EditorView | null>(null);
  const editorDom = useCallback(() => view?.dom, [view]);
  const find = useCallback(() => {
    if (!view) return;
    view.focus();
    openSearchPanel(view);
  }, [view]);
  useFindScope(editorDom, find, search);
  const created = useCallback<NonNullable<Props["onCreateEditor"]>>((created, state) => {
    setView(created);
    onCreateEditor?.(created, state);
  }, [onCreateEditor]);

  return (
    <CodeMirror
      {...props}
      onCreateEditor={created}
      basicSetup={stableSetup}
      onChange={onChange ? stableChange : undefined}
      onUpdate={onUpdate ? stableUpdate : undefined}
      className={["yaml-editor", className].filter(Boolean).join(" ")}
      extensions={extensions}
      theme={THEME}
      height={height}
      style={editorStyle}
    />
  );
}

const THEME = cmTheme();
