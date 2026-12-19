import { useState, useRef, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import MonacoEditor from "@monaco-editor/react";
import { api } from "../utils/api.js";
import toast from "react-hot-toast";
import { SUPPORTED_LANGUAGES, getFileExtension, getLanguageConfig } from "../constants/languages.js";
import ShortcutsModal from "./common/ShortcutsModal.jsx";
import {
  Play,
  Save,
  Copy,
  Download,
  AlignLeft,
  Settings,
  HelpCircle,
  Code2,
  Terminal,
  Eye,
  EyeOff,
  FileCode,
  Keyboard,
  Pause,
  FastForward,
  Square,
} from "lucide-react";

const AUTO_TYPE_STORAGE_KEY = "codetmc_auto_type_prefs";
const AUTO_TYPE_PRESETS = [10, 25, 40, 80, 150];

const loadAutoTypePrefs = () => {
  try {
    const raw = localStorage.getItem(AUTO_TYPE_STORAGE_KEY);
    if (!raw) return { enabled: false, delayMs: 40, mode: "character", showStatusBar: true };
    const parsed = JSON.parse(raw);
    const delayMs = Number(parsed?.delayMs);
    return {
      enabled: Boolean(parsed?.enabled),
      delayMs: Number.isFinite(delayMs) ? Math.min(Math.max(delayMs, 0), 2000) : 40,
      mode: parsed?.mode === "word" ? "word" : "character",
      showStatusBar: parsed?.showStatusBar !== false,
    };
  } catch {
    return { enabled: false, delayMs: 40, mode: "character", showStatusBar: true };
  }
};

const getNextAutoTypeIndex = (text, currentIndex, mode) => {
  if (currentIndex >= text.length) return text.length;
  if (mode === "word") {
    const slice = text.slice(currentIndex);
    const match = slice.match(/^(\s+|[^\s]+)/);
    return match ? currentIndex + match[0].length : currentIndex + 1;
  }
  const codePoint = text.codePointAt(currentIndex);
  return currentIndex + (codePoint > 0xffff ? 2 : 1);
};

const MONACO_THEMES = [
  { id: "vs-dark", name: "VS Dark" },
  { id: "light", name: "Light Mode" },
];

function Editor({
  roomId,
  code,
  language,
  activeFileName = "App.jsx",
  files = [],
  isSaving,
  activeCollaborator,
  onChange,
  onLanguageChange,
  onSave,
  onOpenPreview,
}) {
  const [isCompiling, setIsCompiling] = useState(false);
  const [output, setOutput] = useState("");
  const [stdin, setStdin] = useState("");
  const [isError, setIsError] = useState(false);
  const [executionTime, setExecutionTime] = useState(null);
  const [activeConsoleTab, setActiveConsoleTab] = useState("output");

  // Editor settings states
  const [fontSize, setFontSize] = useState(14);
  const [isMinimapEnabled, setIsMinimapEnabled] = useState(false);
  const [isWordWrapEnabled, setIsWordWrapEnabled] = useState(true);
  const [editorTheme, setEditorTheme] = useState("vs-dark");
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // Auto-Type on paste states
  const initialAutoType = loadAutoTypePrefs();
  const [isAutoTypeEnabled, setIsAutoTypeEnabled] = useState(initialAutoType.enabled);
  const [autoTypeDelayMs, setAutoTypeDelayMs] = useState(initialAutoType.delayMs);
  const [autoTypeMode, setAutoTypeMode] = useState(initialAutoType.mode);
  const [showAutoTypeBar, setShowAutoTypeBar] = useState(initialAutoType.showStatusBar);
  const [isAutoTypeMenuOpen, setIsAutoTypeMenuOpen] = useState(false);
  const [isEditorReady, setIsEditorReady] = useState(false);
  const [autoTypeManualText, setAutoTypeManualText] = useState("");
  const [autoTypeStatus, setAutoTypeStatus] = useState({
    active: false,
    paused: false,
    typedChars: 0,
    totalChars: 0,
  });

  const editorRef = useRef(null);
  const monacoRef = useRef(null);
  const settingsRef = useRef(null);
  const autoTypeMenuRef = useRef(null);
  const autoTypeTimerRef = useRef(null);
  const autoTypeJobRef = useRef(null);
  const isApplyingAutoTypeRef = useRef(false);
  const lastPasteHandledAtRef = useRef(0);
  const autoTypeEnabledRef = useRef(isAutoTypeEnabled);
  const autoTypeDelayRef = useRef(autoTypeDelayMs);
  const autoTypeModeRef = useRef(autoTypeMode);
  const showAutoTypeBarRef = useRef(showAutoTypeBar);
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    autoTypeEnabledRef.current = isAutoTypeEnabled;
    autoTypeDelayRef.current = autoTypeDelayMs;
    autoTypeModeRef.current = autoTypeMode;
    showAutoTypeBarRef.current = showAutoTypeBar;
    try {
      localStorage.setItem(
        AUTO_TYPE_STORAGE_KEY,
        JSON.stringify({
          enabled: isAutoTypeEnabled,
          delayMs: autoTypeDelayMs,
          mode: autoTypeMode,
          showStatusBar: showAutoTypeBar,
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [isAutoTypeEnabled, autoTypeDelayMs, autoTypeMode, showAutoTypeBar]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const clearAutoTypeTimer = () => {
    if (autoTypeTimerRef.current) {
      clearTimeout(autoTypeTimerRef.current);
      autoTypeTimerRef.current = null;
    }
  };

  const stopAutoType = ({ silent = false } = {}) => {
    clearAutoTypeTimer();
    const hadActive = Boolean(autoTypeJobRef.current);
    autoTypeJobRef.current = null;
    setAutoTypeStatus({ active: false, paused: false, typedChars: 0, totalChars: 0 });
    if (hadActive && !silent) {
      toast("Auto-typing stopped");
    }
  };

  const placeCursorAtOffset = (offset) => {
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!editor || !model) return;
    const clamped = Math.max(0, Math.min(offset, model.getValueLength()));
    const pos = model.getPositionAt(clamped);
    editor.setPosition(pos);
    editor.revealPositionIfOutsideViewport(pos);
  };

  const replaceModelRange = (startOffset, endOffset, text) => {
    isApplyingAutoTypeRef.current = true;
    try {
      const editor = editorRef.current;
      const model = editor?.getModel?.();
      const monaco = monacoRef.current;
      if (!editor || !model) return;

      const safeStart = Math.max(0, Math.min(startOffset, model.getValueLength()));
      const safeEnd = Math.max(safeStart, Math.min(endOffset, model.getValueLength()));
      const startPos = model.getPositionAt(safeStart);
      const endPos = model.getPositionAt(safeEnd);
      const range = monaco
        ? new monaco.Range(
            startPos.lineNumber,
            startPos.column,
            endPos.lineNumber,
            endPos.column
          )
        : {
            startLineNumber: startPos.lineNumber,
            startColumn: startPos.column,
            endLineNumber: endPos.lineNumber,
            endColumn: endPos.column,
          };

      const prevLength = model.getValueLength();
      model.applyEdits([{ range, text, forceMoveMarkers: true }]);
      const lengthDelta = model.getValueLength() - prevLength;

      const nextCursorOffset = Math.max(0, Math.min(safeEnd + lengthDelta, model.getValueLength()));
      const nextPos = model.getPositionAt(nextCursorOffset);
      editor.setPosition(nextPos);
      editor.revealPositionIfOutsideViewport(nextPos);

      onChangeRef.current(model.getValue());
      return nextCursorOffset;
    } finally {
      isApplyingAutoTypeRef.current = false;
    }
  };

  const computeHumanDelay = (baseDelayMs, chunk) => {
    if (baseDelayMs <= 0) return 0;
    // Slight natural variance (+/- 18%) and a tiny pause after newlines for human cadence
    const jitter = 0.82 + Math.random() * 0.36;
    let delay = Math.round(baseDelayMs * jitter);
    if (chunk === "\n") {
      delay += Math.round(Math.min(baseDelayMs * 1.1, 140));
    } else if (chunk === " " || chunk === ";" || chunk === ",") {
      delay += Math.round(Math.min(baseDelayMs * 0.35, 45));
    }
    return Math.max(8, delay);
  };

  const scheduleAutoTypeTick = (customDelayMs = null) => {
    clearAutoTypeTimer();
    const job = autoTypeJobRef.current;
    if (!job || job.paused) return;

    const baseDelay = Math.max(0, Math.min(Number(autoTypeDelayRef.current) || 0, 2000));
    const waitMs = customDelayMs !== null ? customDelayMs : baseDelay;

    autoTypeTimerRef.current = setTimeout(() => {
      const currentJob = autoTypeJobRef.current;
      if (!currentJob || currentJob.paused) return;

      const prevIndex = currentJob.index;
      const nextIndex = getNextAutoTypeIndex(
        currentJob.text,
        prevIndex,
        autoTypeModeRef.current
      );
      const chunk = currentJob.text.slice(prevIndex, nextIndex);
      currentJob.index = nextIndex;

      // Insert ONLY the newly typed character/word at the exact cursor offset (no full-file re-render/blink)
      const insertOffset = currentJob.cursorOffset;
      const updatedOffset = replaceModelRange(insertOffset, insertOffset, chunk);
      if (typeof updatedOffset === "number") {
        currentJob.cursorOffset = updatedOffset;
      } else {
        currentJob.cursorOffset += chunk.length;
      }

      if (nextIndex >= currentJob.text.length) {
        autoTypeTimerRef.current = null;
        autoTypeJobRef.current = null;
        setAutoTypeStatus({ active: false, paused: false, typedChars: 0, totalChars: 0 });
        toast.success("Auto-typing complete!");
        return;
      }

      if (showAutoTypeBarRef.current || nextIndex === 1) {
        setAutoTypeStatus({
          active: true,
          paused: false,
          typedChars: nextIndex,
          totalChars: currentJob.text.length,
        });
      }

      const nextBaseDelay = Math.max(0, Math.min(Number(autoTypeDelayRef.current) || 0, 2000));
      scheduleAutoTypeTick(computeHumanDelay(nextBaseDelay, chunk));
    }, waitMs);
  };

  const startAutoTypeFromRange = ({ startOffset, endOffset, rawText }) => {
    const normalizedText = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!normalizedText) return;

    const hadJob = Boolean(autoTypeJobRef.current);
    clearAutoTypeTimer();

    const currentDelay = Math.max(0, Math.min(Number(autoTypeDelayRef.current) || 0, 2000));
    if (currentDelay === 0) {
      replaceModelRange(startOffset, endOffset, normalizedText);
      toast.success("Pasted instantaneously (0ms delay)");
      return;
    }

    autoTypeJobRef.current = {
      cursorOffset: startOffset,
      text: normalizedText,
      index: 0,
      paused: false,
    };

    // Only delete the selected/pasted range if non-empty (never touch the rest of the file)
    if (endOffset > startOffset) {
      const updatedOffset = replaceModelRange(startOffset, endOffset, "");
      if (typeof updatedOffset === "number") {
        autoTypeJobRef.current.cursorOffset = updatedOffset;
      }
    } else {
      placeCursorAtOffset(startOffset);
    }

    setAutoTypeStatus({
      active: true,
      paused: false,
      typedChars: 0,
      totalChars: normalizedText.length,
    });

    if (hadJob) {
      toast("Restarted auto-typing new pasted code");
    } else {
      toast.success(
        `Auto-typing ${normalizedText.length} chars (${currentDelay}ms/${autoTypeModeRef.current === "word" ? "word" : "char"})`
      );
    }

    scheduleAutoTypeTick(currentDelay);
  };

  const startAutoType = (rawText) => {
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!editor || !model) return;

    const selection = editor.getSelection();
    const startOffset = selection
      ? model.getOffsetAt({
          lineNumber: selection.startLineNumber,
          column: selection.startColumn,
        })
      : model.getValueLength();
    const endOffset = selection
      ? model.getOffsetAt({
          lineNumber: selection.endLineNumber,
          column: selection.endColumn,
        })
      : startOffset;

    startAutoTypeFromRange({ startOffset, endOffset, rawText });
  };

  const handleTogglePauseAutoType = () => {
    const job = autoTypeJobRef.current;
    if (!job) return;
    job.paused = !job.paused;
    setAutoTypeStatus((prev) => ({ ...prev, paused: job.paused }));
    if (job.paused) {
      clearAutoTypeTimer();
    } else {
      scheduleAutoTypeTick();
    }
  };

  const handleFinishAutoTypeNow = () => {
    const job = autoTypeJobRef.current;
    if (!job) return;
    clearAutoTypeTimer();
    const remainingText = job.text.slice(job.index);
    const insertOffset = job.cursorOffset;
    autoTypeJobRef.current = null;
    if (remainingText) {
      replaceModelRange(insertOffset, insertOffset, remainingText);
    }
    setAutoTypeStatus({ active: false, paused: false, typedChars: 0, totalChars: 0 });
    toast.success("Auto-typing finished!");
  };

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target)) {
        setIsSettingsOpen(false);
      }
      if (autoTypeMenuRef.current && !autoTypeMenuRef.current.contains(e.target)) {
        setIsAutoTypeMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    return () => {
      clearAutoTypeTimer();
      autoTypeJobRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (autoTypeJobRef.current) {
      stopAutoType({ silent: true });
    }
  }, [activeFileName, roomId]);

  useEffect(() => {
    if (!isEditorReady || !editorRef.current) return undefined;
    const editor = editorRef.current;
    const domNode = editor.getDomNode();
    if (!domNode) return undefined;

    // 1. Capture native paste events on window BEFORE Monaco's internal listeners fire
    const handleWindowPaste = (e) => {
      if (!autoTypeEnabledRef.current) return;
      const isInsideEditor = editor.hasTextFocus() || domNode.contains(e.target);
      if (!isInsideEditor) return;

      const pastedText = e.clipboardData?.getData("text/plain") || "";
      if (!pastedText) return;

      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") {
        e.stopImmediatePropagation();
      }

      lastPasteHandledAtRef.current = Date.now();
      startAutoType(pastedText);
    };

    window.addEventListener("paste", handleWindowPaste, true);

    // 2. Fallback for pastes that bypass DOM paste events (e.g. Monaco context-menu Paste)
    const pasteDisposable = editor.onDidPaste((e) => {
      if (!autoTypeEnabledRef.current || isApplyingAutoTypeRef.current) return;
      if (Date.now() - lastPasteHandledAtRef.current < 150) return;

      const model = editor.getModel();
      if (!model || !e?.range) return;

      const pastedText = model.getValueInRange(e.range);
      if (!pastedText || pastedText.length <= 1) return;

      const startOffset = model.getOffsetAt({
        lineNumber: e.range.startLineNumber,
        column: e.range.startColumn,
      });
      const endOffset = model.getOffsetAt({
        lineNumber: e.range.endLineNumber,
        column: e.range.endColumn,
      });

      startAutoTypeFromRange({ startOffset, endOffset, rawText: pastedText });
    });

    return () => {
      window.removeEventListener("paste", handleWindowPaste, true);
      pasteDisposable?.dispose?.();
    };
  }, [isEditorReady]);

  const handleEditorDidMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    setIsEditorReady(true);

    monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: false,
      noSyntaxValidation: false,
    });

    monaco.languages.typescript.javascriptDefaults.setCompilerOptions({
      target: monaco.languages.typescript.ScriptTarget.ES2020,
      allowNonTsExtensions: true,
      moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
      module: monaco.languages.typescript.ModuleKind.CommonJS,
    });
  };

  const handleRunCode = async () => {
    if (!code.trim()) {
      toast.error("Code is empty");
      return;
    }

    const currentLangConfig = getLanguageConfig(language);
    if (!currentLangConfig.isExecutable) {
      toast.error(`${currentLangConfig.name} is not directly executable. Click 'Web Preview' to render UI!`);
      return;
    }

    setIsCompiling(true);
    setActiveConsoleTab("output");
    setOutput("Compiling code...");
    setIsError(false);
    const startTime = performance.now();

    try {
      const response = await api.compileCode({ code, language, stdin });
      const elapsed = Math.round(performance.now() - startTime);
      setExecutionTime(elapsed);

      if (response.success && response.data) {
        const result = response.data;
        if (result.run && result.run.output !== undefined) {
          setOutput(result.run.output || "Code executed successfully with 0 output.");
          setIsError(result.run.code !== 0);
        } else if (result.compile && result.compile.output) {
          setOutput(result.compile.output);
          setIsError(true);
        } else {
          setOutput("Execution finished.");
        }
      } else {
        setOutput(response.message || "Failed to execute code.");
        setIsError(true);
      }
    } catch (error) {
      setOutput(error.message || "An error occurred during compilation.");
      setIsError(true);
    } finally {
      setIsCompiling(false);
    }
  };

  const handleFormatCode = () => {
    if (editorRef.current) {
      editorRef.current.getAction("editor.action.formatDocument").run();
      toast.success("Document formatted");
    }
  };

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      toast.success("Code copied to clipboard!");
    } catch (err) {
      toast.error("Failed to copy code.");
    }
  };

  const handleDownloadCode = () => {
    const extension = getFileExtension(language);
    const filename = `${roomId || "code"}.${extension}`;
    const blob = new Blob([code], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success(`Downloaded code as ${filename}`);
  };

  const handleManualSave = () => {
    if (onSave) {
      onSave();
    } else {
      toast.success("Workspace snapshot saved!");
    }
  };

  const handleLanguageSelect = (newLang) => {
    onLanguageChange(newLang);
    const langConfig = getLanguageConfig(newLang);
    toast.success(`Language set to ${langConfig.name}`);
  };

  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        handleRunCode();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        handleManualSave();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [code, language, stdin]);

  return (
    <motion.section
      initial={{ opacity: 0, scale: 0.99 }}
      animate={{ opacity: 1, scale: 1 }}
      className="glass-card flex h-full min-h-[600px] flex-col overflow-hidden border border-white/10 shadow-glass relative"
    >
      {/* Streamlined Enterprise IDE Header Toolbar */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-slate-950/90 px-4 py-2.5">
        {/* Left Side: Active File Pill, Language & Status */}
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Active File Badge */}
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/10 border border-white/15 text-white font-mono text-xs font-medium">
            <FileCode size={14} className="text-slate-300" />
            <span>{activeFileName}</span>
          </div>

          {/* Language Selector */}
          <select
            value={language}
            onChange={(e) => handleLanguageSelect(e.target.value)}
            className="rounded-xl border border-white/10 bg-slate-900 px-2.5 py-1 text-xs font-medium text-white outline-none focus:border-[#007AFF] transition-colors duration-150"
          >
            {SUPPORTED_LANGUAGES.map((lang) => (
              <option key={lang.id} value={lang.id}>
                {lang.name}
              </option>
            ))}
          </select>

          {/* Sync indicator */}
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
            <span className={`h-2 w-2 rounded-full ${isSaving ? "bg-amber-400" : "bg-[#30D158]"}`} />
            {isSaving ? "Syncing..." : "Synced"}
          </span>

          {activeCollaborator && (
            <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-medium text-emerald-300 border border-emerald-500/30">
              @{activeCollaborator} editing
            </span>
          )}
        </div>

        {/* Right Side: Run Button, Web Preview & Controls */}
        <div className="flex items-center gap-1.5">
          {/* Live Web Preview Button */}
          <button
            onClick={onOpenPreview}
            className="flex items-center gap-1.5 px-3 py-1 rounded-xl border border-white/10 bg-white/[0.08] hover:bg-white/[0.14] text-slate-100 text-xs font-medium transition-colors duration-150"
            title="Live Webpage Sandbox Preview"
          >
            <Eye size={14} /> Web Preview
          </button>

          {/* Run Code Button */}
          <button
            onClick={handleRunCode}
            disabled={isCompiling}
            className="bg-[#007AFF] hover:bg-[#0062CC] active:bg-[#004999] px-3.5 py-1 rounded-xl text-xs font-medium text-white transition-colors duration-150 flex items-center gap-1.5 border-none shadow-none disabled:opacity-50"
          >
            {isCompiling ? (
              <>
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                Compiling...
              </>
            ) : (
              <>
                <Play size={13} fill="currentColor" /> Run Code
              </>
            )}
          </button>

          {/* Save Snapshot */}
          <button
            onClick={handleManualSave}
            className="px-3 py-1 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] border border-white/10 text-slate-100 text-xs font-medium transition-colors duration-150 flex items-center gap-1"
            title="Save Snapshot (Ctrl+S)"
          >
            <Save size={13} /> Save
          </button>

          {/* Auto-Type on Paste Toggle & Config */}
          <div className="relative" ref={autoTypeMenuRef}>
            <button
              onClick={() => setIsAutoTypeMenuOpen((prev) => !prev)}
              className={`px-2.5 py-1 rounded-xl border text-xs font-medium transition-colors duration-150 flex items-center gap-1.5 ${
                isAutoTypeEnabled
                  ? "bg-emerald-500/20 border-emerald-400/40 text-emerald-300 hover:bg-emerald-500/30"
                  : "bg-white/[0.08] border-white/10 text-slate-200 hover:bg-white/[0.14]"
              }`}
              title="Auto-Type on Paste Settings"
            >
              <Keyboard size={13} />
              <span>Auto-Type</span>
              {isAutoTypeEnabled && (
                <span className="font-mono text-[10px] opacity-90">{autoTypeDelayMs}ms</span>
              )}
              {autoTypeStatus.active && !showAutoTypeBar && (
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    autoTypeStatus.paused ? "bg-amber-400" : "bg-emerald-300 animate-pulse"
                  }`}
                />
              )}
            </button>

            <AnimatePresence>
              {isAutoTypeMenuOpen && (
                <motion.div
                  initial={{ opacity: 0, y: 10, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 10, scale: 0.95 }}
                  className="absolute right-0 mt-2 w-64 rounded-2xl border border-white/10 bg-slate-900/95 p-3.5 backdrop-blur-2xl shadow-glass z-50 text-xs space-y-3"
                >
                  <div className="flex items-center justify-between border-b border-white/10 pb-2">
                    <div>
                      <p className="font-bold text-white">Auto-Type on Paste</p>
                      <p className="text-[10px] text-slate-400">
                        Paste code in editor to type it live
                      </p>
                    </div>
                    <button
                      onClick={() => {
                        const next = !isAutoTypeEnabled;
                        setIsAutoTypeEnabled(next);
                        if (!next && autoTypeJobRef.current) {
                          stopAutoType({ silent: true });
                        }
                        toast.success(next ? `Auto-Type enabled (${autoTypeDelayMs}ms)` : "Auto-Type disabled");
                      }}
                      className={`px-2.5 py-1 rounded-lg border font-bold text-[11px] transition ${
                        isAutoTypeEnabled
                          ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                          : "bg-white/5 text-slate-400 border-white/10"
                      }`}
                    >
                      {isAutoTypeEnabled ? "ON" : "OFF"}
                    </button>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-300">Delay (ms):</span>
                      <input
                        type="number"
                        min={0}
                        max={2000}
                        step={5}
                        value={autoTypeDelayMs}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setAutoTypeDelayMs(
                            Number.isFinite(val) ? Math.min(Math.max(val, 0), 2000) : 0
                          );
                        }}
                        className="w-20 rounded-lg border border-white/10 bg-black/60 px-2 py-1 text-right font-mono text-white outline-none focus:border-[#007AFF]"
                      />
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {AUTO_TYPE_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          onClick={() => setAutoTypeDelayMs(preset)}
                          className={`px-2 py-0.5 rounded-md border font-mono text-[10px] transition ${
                            autoTypeDelayMs === preset
                              ? "bg-[#007AFF]/25 text-sky-300 border-[#007AFF]/50"
                              : "bg-white/5 text-slate-400 border-white/10 hover:text-white"
                          }`}
                        >
                          {preset}ms
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Mode:</span>
                    <div className="flex gap-1">
                      {["character", "word"].map((mode) => (
                        <button
                          key={mode}
                          onClick={() => setAutoTypeMode(mode)}
                          className={`px-2.5 py-1 rounded-lg border capitalize text-[11px] font-medium transition ${
                            autoTypeMode === mode
                              ? "bg-violet-500/20 text-violet-300 border-violet-500/40"
                              : "bg-white/5 text-slate-400 border-white/10 hover:text-white"
                          }`}
                        >
                          {mode}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Progress Bar:</span>
                    <button
                      onClick={() => setShowAutoTypeBar((prev) => !prev)}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition ${
                        showAutoTypeBar
                          ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                          : "bg-white/5 text-slate-400 border-white/10 hover:text-white"
                      }`}
                    >
                      {showAutoTypeBar ? "SHOWN" : "HIDDEN"}
                    </button>
                  </div>

                  {autoTypeStatus.active && (
                    <div className="flex items-center gap-1.5 pt-2 border-t border-white/10">
                      <button
                        onClick={handleTogglePauseAutoType}
                        className="flex-1 flex items-center justify-center gap-1 rounded-lg border border-white/15 bg-white/10 py-1 text-[11px] font-medium text-white hover:bg-white/20 transition"
                      >
                        {autoTypeStatus.paused ? <Play size={11} /> : <Pause size={11} />}
                        {autoTypeStatus.paused ? "Resume" : "Pause"}
                      </button>
                      <button
                        onClick={handleFinishAutoTypeNow}
                        className="flex-1 flex items-center justify-center gap-1 rounded-lg border border-emerald-400/30 bg-emerald-500/20 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/30 transition"
                      >
                        <FastForward size={11} />
                        Finish
                      </button>
                      <button
                        onClick={() => stopAutoType()}
                        className="flex-1 flex items-center justify-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/20 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/30 transition"
                      >
                        <Square size={10} />
                        Stop
                      </button>
                    </div>
                  )}

                  <div className="space-y-1.5 pt-2 border-t border-white/10">
                    <span className="text-slate-300 text-[11px] font-medium">Or paste &amp; type here:</span>
                    <textarea
                      value={autoTypeManualText}
                      onChange={(e) => setAutoTypeManualText(e.target.value)}
                      placeholder="Paste code here..."
                      rows={3}
                      className="w-full resize-none rounded-lg border border-white/10 bg-black/60 p-2 font-mono text-[11px] text-white outline-none focus:border-[#007AFF]"
                      spellCheck="false"
                    />
                    <button
                      onClick={() => {
                        if (!autoTypeManualText.trim()) {
                          toast.error("Paste some code first");
                          return;
                        }
                        if (!isAutoTypeEnabled) setIsAutoTypeEnabled(true);
                        const textToType = autoTypeManualText;
                        setAutoTypeManualText("");
                        setIsAutoTypeMenuOpen(false);
                        startAutoType(textToType);
                      }}
                      className="w-full rounded-lg bg-[#007AFF] hover:bg-[#0062CC] py-1.5 text-[11px] font-semibold text-white transition"
                    >
                      Start Auto-Typing
                    </button>
                  </div>

                  <p className="text-[10px] text-slate-400 leading-relaxed pt-1 border-t border-white/10">
                    When ON, pressing <kbd className="px-1 py-0.5 rounded bg-white/10 text-slate-200">Ctrl+V</kbd> (or right-click Paste) inside the editor types your code using the delay above and syncs live to the room.
                  </p>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Format */}
          <button
            onClick={handleFormatCode}
            className="p-1.5 rounded-xl border border-white/10 bg-white/[0.08] text-slate-300 hover:text-white hover:bg-white/[0.14] transition-colors duration-150"
            title="Format Document"
          >
            <AlignLeft size={14} />
          </button>

          {/* Copy */}
          <button
            onClick={handleCopyCode}
            className="p-1.5 rounded-xl border border-white/10 bg-white/[0.08] text-slate-300 hover:text-white hover:bg-white/[0.14] transition-colors duration-150"
            title="Copy Code"
          >
            <Copy size={14} />
          </button>

          {/* Download */}
          <button
            onClick={handleDownloadCode}
            className="p-1.5 rounded-xl border border-white/10 bg-white/[0.08] text-slate-300 hover:text-white hover:bg-white/[0.14] transition-colors duration-150"
            title="Export Code File"
          >
            <Download size={14} />
          </button>

          {/* Shortcuts */}
          <button
            onClick={() => setIsShortcutsOpen(true)}
            className="p-1.5 rounded-xl border border-white/10 bg-white/[0.08] text-slate-300 hover:text-white hover:bg-white/[0.14] transition-colors duration-150"
            title="Keyboard Shortcuts"
          >
            <HelpCircle size={14} />
          </button>

          {/* IDE Settings Popover */}
          <div className="relative" ref={settingsRef}>
            <button
              onClick={() => setIsSettingsOpen(!isSettingsOpen)}
              className="p-1.5 rounded-xl border border-white/10 bg-white/[0.08] text-slate-300 hover:text-white hover:bg-white/[0.14] transition-colors duration-150"
              title="Editor Preferences"
            >
              <Settings size={14} />
            </button>

            <AnimatePresence>
              {isSettingsOpen && (
                <motion.div
                  initial={{ opacity: 0, y: 10, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 10, scale: 0.95 }}
                  className="absolute right-0 mt-2 w-56 rounded-2xl border border-white/10 bg-slate-900/95 p-3 backdrop-blur-2xl shadow-glass z-50 text-xs space-y-3"
                >
                  <p className="font-bold text-white border-b border-white/10 pb-1.5">IDE Preferences</p>

                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Font Size:</span>
                    <select
                      value={fontSize}
                      onChange={(e) => setFontSize(Number(e.target.value))}
                      className="bg-black/60 border border-white/10 rounded-lg px-2 py-1 text-white"
                    >
                      {[12, 13, 14, 15, 16, 18, 20].map((s) => (
                        <option key={s} value={s}>{s}px</option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Theme:</span>
                    <select
                      value={editorTheme}
                      onChange={(e) => setEditorTheme(e.target.value)}
                      className="bg-black/60 border border-white/10 rounded-lg px-2 py-1 text-white"
                    >
                      {MONACO_THEMES.map((th) => (
                        <option key={th.id} value={th.id}>{th.name}</option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Minimap:</span>
                    <button
                      onClick={() => setIsMinimapEnabled(!isMinimapEnabled)}
                      className={`px-2 py-0.5 rounded-lg border font-bold ${
                        isMinimapEnabled ? "bg-violet-500/20 text-violet-300 border-violet-500/30" : "bg-white/5 text-slate-400 border-white/10"
                      }`}
                    >
                      {isMinimapEnabled ? "ON" : "OFF"}
                    </button>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Word Wrap:</span>
                    <button
                      onClick={() => setIsWordWrapEnabled(!isWordWrapEnabled)}
                      className={`px-2 py-0.5 rounded-lg border font-bold ${
                        isWordWrapEnabled ? "bg-violet-500/20 text-violet-300 border-violet-500/30" : "bg-white/5 text-slate-400 border-white/10"
                      }`}
                    >
                      {isWordWrapEnabled ? "ON" : "OFF"}
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Live Auto-Type Progress Bar */}
      <AnimatePresence>
        {autoTypeStatus.active && showAutoTypeBar && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="relative z-20 border-b border-emerald-500/25 bg-emerald-950/50 px-4 py-1.5 text-xs overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-emerald-200">
                <span
                  className={`h-2 w-2 rounded-full ${
                    autoTypeStatus.paused ? "bg-amber-400" : "bg-emerald-400 animate-pulse"
                  }`}
                />
                <span className="font-medium">
                  {autoTypeStatus.paused ? "Auto-type paused" : "Auto-typing..."}
                </span>
                <span className="font-mono text-[11px] text-emerald-300/80">
                  {autoTypeStatus.typedChars} / {autoTypeStatus.totalChars} chars (
                  {autoTypeStatus.totalChars > 0
                    ? Math.round((autoTypeStatus.typedChars / autoTypeStatus.totalChars) * 100)
                    : 0}
                  %) · {autoTypeDelayMs}ms
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  onClick={handleTogglePauseAutoType}
                  className="flex items-center gap-1 rounded-lg border border-white/15 bg-white/10 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-white/20 transition"
                >
                  {autoTypeStatus.paused ? <Play size={11} /> : <Pause size={11} />}
                  {autoTypeStatus.paused ? "Resume" : "Pause"}
                </button>
                <button
                  onClick={handleFinishAutoTypeNow}
                  className="flex items-center gap-1 rounded-lg border border-emerald-400/30 bg-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/30 transition"
                >
                  <FastForward size={11} />
                  Finish Now
                </button>
                <button
                  onClick={() => stopAutoType()}
                  className="flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/30 transition"
                >
                  <Square size={10} />
                  Stop
                </button>
                <button
                  onClick={() => setShowAutoTypeBar(false)}
                  className="flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-white/15 hover:text-white transition"
                  title="Hide progress bar (re-enable in Auto-Type menu)"
                >
                  <EyeOff size={11} />
                  Hide
                </button>
              </div>
            </div>
            <div className="mt-1.5 h-1 w-full rounded-full bg-white/10 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-emerald-400 to-sky-400 transition-all duration-100"
                style={{
                  width: `${
                    autoTypeStatus.totalChars > 0
                      ? (autoTypeStatus.typedChars / autoTypeStatus.totalChars) * 100
                      : 0
                  }%`,
                }}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Monaco Code Editor Workspace */}
      <div className="flex flex-1 flex-col bg-[#0b1220] relative min-h-[350px] overflow-hidden z-10">
        <MonacoEditor
          height="100%"
          language={getLanguageConfig(language).monacoLanguage}
          path={activeFileName}
          value={code}
          onChange={(value) => onChange(value || "")}
          onMount={handleEditorDidMount}
          theme={editorTheme}
          options={{
            automaticLayout: true,
            minimap: { enabled: isMinimapEnabled },
            fontFamily: "JetBrains Mono, SF Mono, Menlo, monospace",
            fontSize: fontSize,
            smoothScrolling: true,
            padding: { top: 16, bottom: 16 },
            tabSize: 2,
            wordWrap: isWordWrapEnabled ? "on" : "off",
            formatOnPaste: true,
            formatOnType: true,
            suggestOnTriggerCharacters: true,
            acceptSuggestionOnEnter: "on",
            quickSuggestions: true,
            inlineSuggest: { enabled: true },
            bracketPairColorization: { enabled: true },
            cursorBlinking: "smooth",
            cursorSmoothCaretAnimation: "on",
            renderLineHighlight: "all",
            scrollBeyondLastLine: false,
            fixedOverflowWidgets: true,
          }}
        />
      </div>

      {/* Compiler Terminal Output */}
      <div className="flex flex-col border-t border-white/10 bg-slate-950/90 relative z-20">
        <div className="flex items-center justify-between border-b border-white/10 bg-slate-900/60 px-4 py-2 text-xs">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setActiveConsoleTab("output")}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                activeConsoleTab === "output"
                  ? "bg-violet-500/20 text-violet-300 border border-violet-500/30"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Terminal Output
            </button>
            <button
              onClick={() => setActiveConsoleTab("stdin")}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                activeConsoleTab === "stdin"
                  ? "bg-violet-500/20 text-violet-300 border border-violet-500/30"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Stdin Input {stdin.trim() ? "•" : ""}
            </button>
          </div>

          <div className="flex items-center gap-3">
            {executionTime !== null && (
              <span className="text-[11px] font-mono text-slate-400">
                Exec: {executionTime}ms
              </span>
            )}
            {output && (
              <button
                onClick={() => {
                  setOutput("");
                  setExecutionTime(null);
                }}
                className="text-[11px] text-slate-400 hover:text-slate-200 underline"
              >
                Clear Console
              </button>
            )}
          </div>
        </div>

        {activeConsoleTab === "output" ? (
          <div className="h-32 overflow-y-auto p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap scrollbar-thin bg-black/50">
            {output ? (
              <div className={isError ? "text-rose-400 font-semibold" : "text-emerald-400 font-semibold"}>
                {output}
              </div>
            ) : (
              <div className="text-slate-500 italic flex items-center gap-2">
                <Terminal size={14} />
                <span>Output console ready. Press "Run Code" or Ctrl+Enter to execute.</span>
              </div>
            )}
          </div>
        ) : (
          <div className="h-32 bg-black/50 p-2">
            <textarea
              value={stdin}
              onChange={(e) => setStdin(e.target.value)}
              placeholder="Enter standard input (stdin) values..."
              className="h-full w-full resize-none bg-transparent p-2 text-xs font-mono text-slate-200 outline-none placeholder:text-slate-600"
              spellCheck="false"
            />
          </div>
        )}
      </div>

      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />
    </motion.section>
  );
}

export default Editor;
