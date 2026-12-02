import { useEffect, useRef } from "react";
import { editor } from "monaco-editor/esm/vs/editor/editor.api";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import "monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution";

// The Vite worker and syntax modules ship with Studio; no loader contacts a CDN.
window.MonacoEnvironment = { getWorker: () => new EditorWorker() };

export default function SourceViewer({
  source,
  language,
  original,
}: {
  source: string;
  language: string;
  original?: string;
}) {
  const element = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = element.current;
    if (!node) return;
    const mode =
      language === "text" ? "plaintext" : language === "c" ? "cpp" : language;
    const modifiedModel = editor.createModel(source, mode);
    const options = {
      readOnly: true,
      domReadOnly: true,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 12,
      fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace",
      theme: "vs-dark",
    } satisfies editor.IStandaloneEditorConstructionOptions;

    if (original === undefined) {
      const view = editor.create(node, {
        ...options,
        model: modifiedModel,
        ariaLabel: "Read-only experiment source",
      });
      return () => {
        view.dispose();
        modifiedModel.dispose();
      };
    }

    const originalModel = editor.createModel(original, mode);
    const view = editor.createDiffEditor(node, {
      ...options,
      originalEditable: false,
      originalAriaLabel: "Read-only comparison source, original",
      modifiedAriaLabel: "Read-only experiment source, modified",
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 700,
    });
    view.setModel({ original: originalModel, modified: modifiedModel });
    return () => {
      view.dispose();
      originalModel.dispose();
      modifiedModel.dispose();
    };
  }, [source, language, original]);

  return <div className="analysis-editor" ref={element} />;
}
