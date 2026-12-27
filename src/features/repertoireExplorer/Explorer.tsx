import {
  ActionIcon,
  Box,
  Button,
  Group,
  Input,
  Menu,
  Paper,
  Popover,
  Select,
  Stack,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import {
  IconBook,
  IconBookmark,
  IconBookmarkFilled,
  IconChevronDown,
  IconChevronRight,
  IconDots,
  IconSearch,
  IconAdjustments,
  IconPin,
  IconTarget,
  IconX,
} from "@tabler/icons-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useAtom, useAtomValue } from "jotai";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useStore } from "zustand";
import type { FileMetadata } from "@/components/files/file";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { type Deck, type Line, status } from "@/features/lineTraining/lines";
import { groupLineSchedules, sharedSchedules } from "@/features/lineTraining/transpositions";
import { linePreferences } from "@/features/lineTraining/useLineTraining";
import { deckKey, loadDeck, loadRecentMisses } from "@/features/lineTraining/storage";
import { keyMapAtom } from "@/state/keybinds";
import type { TreeState } from "@/utils/treeReducer";
import {
  branchLines,
  type Chapter,
  displayChildren,
  type Entry,
  indexChapter,
  prepareSearch,
  normalize,
} from "./catalog";
import { displayChapterTitle, type HierarchyRow, simplifiedHierarchy } from "./hierarchy";
import { openings } from "./openings";
import {
  emptyPreferences,
  explorerPreferences,
  hierarchyModeAtom,
  locationKey,
  type Preferences,
} from "./preferences";
import { discoverRepertoires, readChapter } from "./sources";
import classes from "./Explorer.module.css";

export type ExplorerAction = "study" | "line" | "branch" | "due" | "scope";
type Source = { chapter: number; model: Chapter; deck?: Deck };
type Row = {
  source: Source;
  entry: Entry;
  depth: number;
  projected?: HierarchyRow;
  pinned?: boolean;
};
const within = (a: number[], b: number[]) => a.length <= b.length && a.every((i, n) => b[n] === i);
const filters = [
  "All variations",
  "Due",
  "Unseen",
  "Practised",
  "Frequently missed",
  "Bookmarked",
  "Manual only",
];
const views = ["Variations", "Bookmarks", "Recent study", "Recent misses"];
const emptyChapters: Source[] = [];
const beginning: number[] = [];

export default function Explorer({
  file,
  chapter,
  directory,
  focusSearch,
  close,
  activate,
  trainingPath,
  trainingAnchor,
  trainingDeck,
  training,
  clearTrainingScope,
}: {
  file: FileMetadata;
  chapter: number;
  directory: string;
  focusSearch: boolean;
  close: () => void;
  trainingPath?: number[];
  trainingAnchor?: number[];
  trainingDeck?: Deck;
  training?: boolean;
  clearTrainingScope?: () => void;
  activate: (
    action: ExplorerAction,
    file: FileMetadata,
    chapter: number,
    signal: AbortSignal,
    prepare: (tree: TreeState) => { path: number[]; lines: ReturnType<typeof branchLines> },
  ) => Promise<void>;
}) {
  const { mergeTransposed, start } = useAtomValue(linePreferences);
  const merge = mergeTransposed !== false;
  const store = useContext(TreeStateContext)!;
  const root = useStore(store, (s) => s.root);
  const headers = useStore(store, (s) => s.headers);
  const boardAnchor = useStore(store, (s) =>
    start === "current" && !trainingAnchor ? s.position : beginning,
  );
  const currentAnchor = trainingAnchor ?? boardAnchor;
  const current = useMemo(() => indexChapter({ root, headers, openings }), [root, headers]);
  const [hierarchyMode, setHierarchyMode] = useAtom(hierarchyModeAtom);
  const [allPrefs, save] = useAtom(explorerPreferences);
  const prefs = allPrefs[file.path] ?? emptyPreferences;
  const update = (fn: (prev: Preferences) => Preferences, path = file.path) =>
    save((all) => ({ ...all, [path]: fn(all[path] ?? emptyPreferences) }));
  const [showFilters, setShowFilters] = useState(false);
  const [filter, setFilter] = useState(filters[0]);
  const [view, setView] = useState(views[0]);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<string>();
  const [activeId, setActiveId] = useState("");
  const [revealed, setRevealed] = useState<{ chapter: number; id: string }>();
  const scrollTarget = useRef<string>(undefined);
  const activation = useRef<AbortController>(null);
  const [files, setFiles] = useState<FileMetadata[]>();
  const [scope, setScope] = useState("chapter");
  const [loaded, setLoaded] = useState<{ path: string; chapters: Source[] }>();
  const [deck, setDeck] = useState<{ key: string; cards: Deck }>();
  const [busy, setBusy] = useState("");
  const [acting, setActing] = useState(false);
  const [problem, setProblem] = useState("");
  const [rename, setRename] = useState<{ key: string; title: string }>();
  const [now, setNow] = useState(Date.now);
  const load = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const keyMap = useAtomValue(keyMapAtom);
  const shortcut = !Object.values(keyMap).some((key) =>
    /(?:ctrl|meta|cmd|mod)\+f\b/i.test(key.keys),
  );
  useHotkeys(
    "mod+f",
    (event) => {
      event.preventDefault();
      input.current?.focus();
    },
    { enabled: shortcut, enableOnFormTags: true },
  );

  useEffect(() => {
    if (focusSearch) input.current?.focus();
  }, [focusSearch]);

  const deckId = deckKey(file.path, chapter, current.side);
  useEffect(() => {
    let cancelled = false;
    void loadDeck(deckId).then(
      (cards) => {
        if (!cancelled) setDeck({ key: deckId, cards });
      },
      () => {
        if (!cancelled) setProblem("Line training progress could not be loaded.");
      },
    );
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [deckId]);
  useEffect(
    () => () => {
      load.current?.abort();
      activation.current?.abort();
    },
    [],
  );

  async function changeScope(value: string) {
    load.current?.abort();
    activation.current?.abort();
    setScope(value);
    setBusy("");
    setProblem("");
    if (value === "chapter") {
      setLoaded(undefined);
      return;
    }
    const controller = new AbortController();
    load.current = controller;
    const { signal } = controller;
    try {
      if (value === "browse") {
        setBusy("Finding repertoire files…");
        setFiles(await discoverRepertoires(directory, signal));
        signal.throwIfAborted();
        setScope("chapter");
        return;
      }
      const source = value === "file" ? file : files?.find((f) => f.path === value);
      if (!source) return;
      setLoaded({ path: source.path, chapters: [] });
      let failures = 0;
      const total = source.numGames;
      for (let i = 0; i < total; i++) {
        signal.throwIfAborted();
        setBusy(`Reading chapter ${i + 1} of ${total}…`);
        try {
          const { root, headers } = await readChapter(source.path, i);
          signal.throwIfAborted();
          const model = indexChapter({ root, headers, openings });
          const deck = await loadDeck(deckKey(source.path, i, model.side)).catch(() => undefined);
          signal.throwIfAborted();
          setLoaded((previous) =>
            previous?.path === source.path
              ? {
                  ...previous,
                  chapters: previous.chapters.some((entry) => entry.chapter === i)
                    ? previous.chapters
                    : [...previous.chapters, { chapter: i, model, deck }],
                }
              : previous,
          );
        } catch {
          if (signal.aborted) break;
          failures++;
        }
      }
      if (failures && !signal.aborted) setProblem(`${failures} chapter(s) could not be read.`);
    } catch (error) {
      if (!signal.aborted) setProblem(String(error));
    } finally {
      if (!signal.aborted) setBusy("");
    }
  }

  const sourceFile =
    scope === "chapter" || scope === "file" || scope === "browse"
      ? file
      : (files?.find((f) => f.path === scope) ?? file);
  const sourcePrefs =
    sourceFile.path === file.path ? prefs : (allPrefs[sourceFile.path] ?? emptyPreferences);
  const scopedChapters =
    scope !== "chapter" && loaded?.path === sourceFile.path ? loaded.chapters : emptyChapters;
  const currentDeck = trainingDeck ?? (deck?.key === deckId ? deck.cards : undefined);
  useEffect(() => {
    if (scope !== "file") return;
    // Keep edits to the live chapter when switching to a different chapter
    // within the same loaded scope. The other chapter indexes remain usable.
    setLoaded((previous) => {
      if (previous?.path !== file.path) return previous;
      const cached = previous.chapters.find((entry) => entry.chapter === chapter);
      const cards = currentDeck ?? cached?.deck;
      if (cached?.model === current && cached.deck === cards) return previous;
      return {
        ...previous,
        chapters: [
          ...previous.chapters.filter((entry) => entry.chapter !== chapter),
          { chapter, model: current, deck: cards },
        ],
      };
    });
  }, [scope, chapter, current, currentDeck, file.path, loaded?.path]);
  const chapters = useMemo(() => {
    const others = scopedChapters.filter(
      (c) => sourceFile.path !== file.path || c.chapter !== chapter,
    );
    if (sourceFile.path === file.path) others.push({ chapter, model: current, deck: currentDeck });
    return others.sort((a, b) => a.chapter - b.chapter);
  }, [scopedChapters, sourceFile.path, file.path, chapter, current, currentDeck]);

  const [misses, setMisses] = useState<{
    path: string;
    byChapter: Map<number, Map<string, number>>;
  }>();
  useEffect(() => {
    if (view !== "Recent misses") return;
    let cancelled = false;
    void (async () => {
      const byChapter = new Map<number, Map<string, number>>();
      for (const source of chapters) {
        if (cancelled) return;
        const key = deckKey(sourceFile.path, source.chapter, source.model.side);
        byChapter.set(source.chapter, await loadRecentMisses(key));
      }
      if (!cancelled) setMisses({ path: sourceFile.path, byChapter });
    })().catch(() => {
      if (!cancelled) setProblem("Recent missed lines could not be loaded.");
    });
    return () => {
      cancelled = true;
    };
  }, [view, chapters, sourceFile.path]);
  const missHistory = misses?.path === sourceFile.path ? misses.byChapter : undefined;
  const currentLocation = () => current.byPath.get(store.getState().position.join(","));
  const searching = !!query.trim() || filter !== filters[0] || view !== views[0] || !!target;
  const reveal = (entry: Entry, source: Source, path = sourceFile.path) =>
    update((prev) => {
      const expanded = { ...prev.expanded };
      for (let parent = entry.parent; parent; parent = parent.parent) {
        expanded[locationKey(source.chapter, parent.id)] = true;
      }
      return { ...prev, expanded };
    }, path);
  const keyFor = (source: Source, entry: Entry) => locationKey(source.chapter, entry.id);
  const displayKey = (row: Row) => (row.pinned ? "pinned:" : "") + keyFor(row.source, row.entry);
  const toggle = (key: string, initial: boolean) =>
    update(
      (prev) => ({
        ...prev,
        expanded: { ...prev.expanded, [key]: !(prev.expanded[key] ?? initial) },
      }),
      sourceFile.path,
    );
  const nameOf = (row: Row) =>
    sourcePrefs.names[keyFor(row.source, row.entry)]?.trim() ||
    (training && row.entry === row.source.model.tree && row.projected?.opening) ||
    row.projected?.name ||
    (row.entry === row.source.model.tree && row.entry.name === "Untitled chapter"
      ? displayChapterTitle(row.source.model)
      : row.entry.name);
  const bookmarked = useMemo(
    () => new Set(sourcePrefs.bookmarks.map((b) => locationKey(b.chapter, b.id))),
    [sourcePrefs.bookmarks],
  );
  function bookmark(row: Row, path = sourceFile.path) {
    const { source, entry } = row;
    const key = keyFor(source, entry);
    update(
      (prev) => ({
        ...prev,
        bookmarks: prev.bookmarks.some((b) => locationKey(b.chapter, b.id) === key)
          ? prev.bookmarks.filter((b) => locationKey(b.chapter, b.id) !== key)
          : [...prev.bookmarks, { chapter: source.chapter, id: entry.id }],
      }),
      path,
    );
  }

  const projections = useMemo(() => {
    if (searching || hierarchyMode === "detailed") return undefined;
    return new Map(
      chapters.map((source) => [
        source.chapter,
        simplifiedHierarchy(source.model, {
          customName: (entry) => sourcePrefs.names[locationKey(source.chapter, entry.id)],
          reveal: revealed?.chapter === source.chapter ? revealed.id : undefined,
        }),
      ]),
    );
  }, [chapters, hierarchyMode, revealed, searching, sourcePrefs.names]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    if (!searching && !sourcePrefs.pinnedCollapsed) {
      const sources = new Map(chapters.map((source) => [source.chapter, source]));
      for (const saved of sourcePrefs.bookmarks) {
        const source = sources.get(saved.chapter);
        const entry = source?.model.byId.get(saved.id);
        if (source && entry) out.push({ source, entry, depth: 0, pinned: true });
      }
    }
    const match = prepareSearch(query);
    for (const source of chapters) {
      const customName = (entry: Entry) => sourcePrefs.names[keyFor(source, entry)];
      const revealId = revealed?.chapter === source.chapter ? revealed.id : undefined;
      function group(entry: Entry, depth: number, projected?: HierarchyRow) {
        out.push({ source, entry, depth, projected });
        if (
          sourcePrefs.expanded[keyFor(source, entry)] ??
          sourcePrefs.chapterExpansion?.[source.chapter] ??
          depth === 0
        ) {
          if (projected) {
            for (const child of projected.children) group(child.entry, depth + 1, child);
          } else {
            for (const child of displayChildren(
              entry,
              revealId,
              (entry) => !!customName(entry)?.trim(),
            )) {
              group(child, depth + 1);
            }
          }
        }
      }
      if (!searching) {
        group(source.model.tree, 0, projections?.get(source.chapter));
        continue;
      }
      const candidates = target
        ? (source.model.byPosition.get(target) ?? [])
        : view === "Bookmarks" || view === "Recent study" || filter === "Bookmarked"
          ? (view === "Bookmarks" || filter === "Bookmarked"
              ? sourcePrefs.bookmarks
              : sourcePrefs.recent
            )
              .filter((saved) => saved.chapter === source.chapter)
              .flatMap((saved) => source.model.byId.get(saved.id) ?? [])
          : query.trim() && filter === filters[0] && view === views[0]
            ? [
                ...source.model.annotated.filter((e) => e.note.includes(normalize(query.trim()))),
                ...source.model.leaves,
              ]
            : source.model.leaves;
      for (const entry of candidates) {
        const card = entry.lineId ? source.deck?.get(entry.lineId) : undefined;
        const grade = entry.lineId && source.deck ? status(card, now) : "";
        const key = keyFor(source, entry);
        if (
          view === "Recent misses" &&
          (!entry.lineId || !missHistory?.get(source.chapter)?.has(entry.lineId))
        )
          continue;
        if (filter === "Due" && grade !== "Due") continue;
        if (filter === "Unseen" && grade !== "Unseen") continue;
        if (filter === "Practised" && !card) continue;
        if (filter === "Frequently missed" && (card?.incorrect ?? 0) < 2) continue;
        if (filter === "Bookmarked" && !bookmarked.has(key)) continue;
        if (filter === "Manual only" && (!entry.manual || !entry.lineId)) continue;
        const aliases = [];
        for (let group: Entry | undefined = entry; group; group = group.parent) {
          const alias = sourcePrefs.names[keyFor(source, group)];
          if (alias) aliases.push(alias);
        }
        if (match(entry, aliases.join(" "))) out.push({ source, entry, depth: 0 });
      }
    }
    if (view === "Recent study" && !target) {
      const ranks = new Map(
        sourcePrefs.recent.map((item, i) => [locationKey(item.chapter, item.id), i]),
      );
      out.sort(
        (a, b) =>
          (ranks.get(keyFor(a.source, a.entry)) ?? Infinity) -
          (ranks.get(keyFor(b.source, b.entry)) ?? Infinity),
      );
    }
    if (view === "Recent misses") {
      const date = ({ source, entry }: Row) =>
        missHistory?.get(source.chapter)?.get(entry.lineId ?? "") ?? 0;
      out.sort((a, b) => date(b) - date(a));
    }
    return out;
  }, [
    chapters,
    sourcePrefs,
    projections,
    searching,
    filter,
    now,
    query,
    view,
    target,
    bookmarked,
    revealed,
    missHistory,
  ]);

  const pinnedDetails = useMemo(() => {
    const groups = new Map<string, Row[]>();
    // Pinned entries are at the front of the existing virtual list.
    for (const row of rows) {
      if (!row.pinned) break;
      const name =
        sourcePrefs.names[locationKey(row.source.chapter, row.entry.id)]?.trim() || row.entry.name;
      const key = normalize(name);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    const details = new Map<Row, string>();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const sequences = group.map(({ entry }) => entry.notation.split(" ").filter(Boolean));
      let shared = 0;
      while (
        sequences[0][shared] &&
        sequences.every((moves) => moves[shared] === sequences[0][shared])
      )
        shared++;
      const labels = sequences.map(
        (moves) =>
          moves.slice(shared).join(" ") ||
          (moves.length ? `Through ${moves.at(-1)}` : "Chapter start"),
      );
      const counts = new Map<string, number>();
      for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
      group.forEach((row, index) => {
        const label = labels[index];
        details.set(
          row,
          (counts.get(label) ?? 0) > 1
            ? `${row.source.chapter + 1}. ${displayChapterTitle(row.source.model)} · ${label}`
            : label,
        );
      });
    }
    return details;
  }, [rows, sourcePrefs.names]);

  const anchorFor = useCallback(
    (model: Chapter, path: number[], liveChapter: boolean) => {
      if (start === "marked") return model.markedStart?.length ? model.markedStart : undefined;
      if (start === "current") return liveChapter ? currentAnchor : path;
      return beginning;
    },
    [start, currentAnchor],
  );

  const eligiblePool = useMemo(() => {
    const pools = new WeakMap<Entry, WeakMap<number[], Line[]>>();
    return (model: Chapter, entry: Entry, anchor: number[]) => {
      let byAnchor = pools.get(entry);
      if (!byAnchor) pools.set(entry, (byAnchor = new WeakMap()));
      let lines = byAnchor.get(anchor);
      if (!lines) {
        lines = branchLines(model, entry, false, anchor);
        byAnchor.set(anchor, lines);
      }
      return lines;
    };
  }, []);

  const trainingCounts = useMemo(() => {
    type Counts = { eligible: number; due: number; practised: number };
    const cache = new WeakMap<Source, Map<Entry, Counts>>();
    return (source: Source, entry: Entry) => {
      const { model, deck } = source;
      let countsByEntry = cache.get(source);
      if (!countsByEntry) {
        countsByEntry = new Map();
        cache.set(source, countsByEntry);
      }
      const cached = countsByEntry.get(entry);
      if (cached) return cached;
      const anchor = anchorFor(
        model,
        entry.path,
        sourceFile.path === file.path && source.chapter === chapter,
      );
      const counts = { eligible: 0, due: 0, practised: 0 };
      if (anchor) {
        const pool = eligiblePool(model, entry, anchor);
        const groups = groupLineSchedules(
          pool,
          deck ?? new Map(),
          merge,
          (line) => line.transpositionKey,
        );
        let schedules: Map<string, string> | undefined;
        if (merge && deck?.size && entry.path.length && groups.length) {
          schedules = sharedSchedules(eligiblePool(model, model.tree, anchor), pool, deck, true);
        }
        counts.eligible = groups.length;
        for (const { line } of groups) {
          const state = status(deck?.get(schedules?.get(line.id) ?? line.id), now);
          if (state === "Due") counts.due++;
          if (state === "Practiced") counts.practised++;
        }
      }
      countsByEntry.set(entry, counts);
      return counts;
    };
  }, [merge, now, anchorFor, sourceFile.path, file.path, chapter, eligiblePool]);

  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewport.current,
    estimateSize: (i) =>
      pinnedDetails.has(rows[i])
        ? 46
        : training && hierarchyMode !== "detailed" && !searching
          ? 32
          : 56,
    getItemKey: (i) => displayKey(rows[i]),
    overscan: 8,
  });

  useEffect(() => {
    if (!scrollTarget.current || searching) return;
    const index = rows.findIndex((row) => keyFor(row.source, row.entry) === scrollTarget.current);
    if (index >= 0) list.scrollToIndex(index, { align: "auto" });
    scrollTarget.current = undefined;
  }, [rows, list, searching]);

  function clearSearch() {
    setQuery("");
    setFilter(filters[0]);
    setView(views[0]);
    setTarget(undefined);
  }

  async function perform(row: Row, action: ExplorerAction) {
    if (acting) return;
    const { source, entry } = row;
    setProblem("");
    setActing(true);
    const controller = new AbortController();
    activation.current = controller;
    try {
      await activate(action, sourceFile, source.chapter, controller.signal, ({ root, headers }) => {
        const model = indexChapter({ root, headers, openings });
        const fresh = model.byId.get(entry.id);
        if (!fresh)
          throw new Error("The saved position changed. Reload this repertoire and try again.");
        const anchor = anchorFor(
          model,
          fresh.path,
          sourceFile.path === file.path && source.chapter === chapter,
        );
        return {
          path: fresh.path,
          lines:
            action !== "study" && anchor
              ? branchLines(model, fresh, action === "line", anchor)
              : [],
        };
      });
      if (action === "study") {
        reveal(entry, source);
        update(
          (prev) => ({
            ...prev,
            recent: [
              { chapter: source.chapter, id: entry.id },
              ...prev.recent.filter(
                (saved) => saved.chapter !== source.chapter || saved.id !== entry.id,
              ),
            ].slice(0, 30),
          }),
          sourceFile.path,
        );
        const key = keyFor(source, entry);
        setActiveId(displayKey(row));
        if (searching) {
          setRevealed({ chapter: source.chapter, id: entry.id });
          scrollTarget.current = key;
          clearSearch();
        }
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setActing(false);
    }
  }

  function expandAll(expanded: boolean) {
    const affected = new Set(chapters.map((source) => source.chapter));
    update(
      (prev) => ({
        ...prev,
        chapterExpansion: {
          ...prev.chapterExpansion,
          ...Object.fromEntries(chapters.map((source) => [source.chapter, expanded])),
        },
        expanded: Object.fromEntries(
          Object.entries(prev.expanded).filter(([key]) => {
            const [chapter] = JSON.parse(key) as [number, string];
            return !affected.has(chapter);
          }),
        ),
      }),
      sourceFile.path,
    );
  }

  const rowByPath = useMemo(() => {
    const paths = new Map<string, number>();
    if (sourceFile.path === file.path)
      rows.forEach(({ source, entry, pinned, projected }, index) => {
        if (source.chapter !== chapter) return;
        const first = searching ? entry.path : (projected?.first.path ?? entry.path);
        const key = first.join(",");
        if (!pinned || !paths.has(key)) paths.set(key, index);
      });
    return paths;
  }, [chapter, file.path, rows, searching, sourceFile.path]);
  // A board move within the same collapsed row need not render the Explorer.
  // Subscribe to its visible highlight instead of the full position path.
  const highlighted = useStore(store, ({ position }) => {
    const min = searching ? position.length : 0;
    for (let n = position.length; n >= min; n--) {
      const index = rowByPath.get(position.slice(0, n).join(","));
      if (index !== undefined) return index;
    }
    return -1;
  });
  const focusIndex = Math.max(
    0,
    rows.findIndex((row) => displayKey(row) === activeId),
  );
  function focusRow(index: number) {
    const row = rows[index];
    if (!row) return;
    const key = displayKey(row);
    setActiveId(key);
    list.scrollToIndex(index);
    requestAnimationFrame(() => {
      [...(viewport.current?.querySelectorAll<HTMLButtonElement>("[data-explorer-row]") ?? [])]
        .find((button) => button.dataset.explorerFocus === key)
        ?.focus();
    });
  }

  const explorerMenu = (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <ActionIcon variant="subtle" aria-label="Explorer options">
          <IconDots size={16} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Opening hierarchy</Menu.Label>
        <Menu.Item onClick={() => setHierarchyMode("simplified")}>
          {hierarchyMode !== "detailed" ? "✓ Simplified" : "Simplified"}
        </Menu.Item>
        <Menu.Item onClick={() => setHierarchyMode("detailed")}>
          {hierarchyMode === "detailed" ? "✓ Detailed" : "Detailed"}
        </Menu.Item>
        <Menu.Divider />
        <Menu.Item
          onClick={() => {
            clearSearch();
            expandAll(true);
          }}
        >
          Expand all
        </Menu.Item>
        <Menu.Item
          onClick={() => {
            clearSearch();
            expandAll(false);
          }}
        >
          Collapse all
        </Menu.Item>
        <Menu.Item
          onClick={() => {
            const key = currentLocation()?.positionKey;
            if (key) {
              clearSearch();
              setTarget(key);
            }
          }}
        >
          Find current position
        </Menu.Item>
        <Menu.Item
          onClick={() => {
            const entry = currentLocation();
            if (entry)
              bookmark({ source: { chapter, model: current }, entry, depth: 0 }, file.path);
          }}
        >
          Toggle bookmark for current position
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );

  return (
    <Paper
      withBorder={!training}
      flex={1}
      className={classes.explorer}
      data-repertoire-explorer
      data-training-explorer={training || undefined}
      data-detailed={hierarchyMode === "detailed" || searching || undefined}
    >
      <Stack h="100%" gap={training ? 3 : 5}>
        {!training && (
          <Group px="xs" pt={5} justify="space-between" gap={5}>
            <Button size="compact-xs" variant="subtle" onClick={close}>
              Tree notation
            </Button>
            <Text size="xs" fw={600}>
              Repertoire Explorer
            </Text>
            {explorerMenu}
          </Group>
        )}
        <Group px={training ? 2 : "xs"} gap={5} wrap="nowrap">
          <TextInput
            flex={1}
            size="xs"
            ref={input}
            aria-label="Search repertoire"
            placeholder={training ? "Search variations" : "Search names, ECO, moves or comments"}
            leftSection={<IconSearch size={14} />}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                focusRow(0);
              }
              if (e.key === "Enter" && rows[0]) {
                e.preventDefault();
                void perform(rows[0], "study");
              }
              if (e.key === "Escape") clearSearch();
            }}
            rightSection={
              query && (
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    input.current?.focus();
                  }}
                >
                  <IconX size={14} />
                </ActionIcon>
              )
            }
          />
          <Popover
            opened={showFilters}
            onChange={setShowFilters}
            withinPortal
            width={250}
            position="bottom-end"
          >
            <Popover.Target>
              <ActionIcon
                variant={showFilters ? "light" : "subtle"}
                aria-label="Search filters"
                onClick={() => setShowFilters(!showFilters)}
              >
                <IconAdjustments size={16} />
              </ActionIcon>
            </Popover.Target>
            <Popover.Dropdown>
              <Stack gap={6}>
                <Select
                  size="xs"
                  label="Filter by line training status"
                  comboboxProps={{ withinPortal: false }}
                  value={filter}
                  allowDeselect={false}
                  data={filters}
                  onChange={(value) => value && setFilter(value)}
                />

                <Select
                  flex={1}
                  size="xs"
                  label="Search scope"
                  comboboxProps={{ withinPortal: false }}
                  value={scope}
                  allowDeselect={false}
                  data={[
                    { value: "chapter", label: "Current chapter" },
                    { value: "file", label: "All chapters in this repertoire" },
                    ...(files ?? [])
                      .filter((f) => f.path !== file.path)
                      .map((f) => ({ value: f.path, label: f.name })),
                    {
                      value: "browse",
                      label: files ? "Refresh repertoire files…" : "Find other repertoire files…",
                    },
                  ]}
                  onChange={(value) => value && void changeScope(value)}
                />
                <Select
                  size="xs"
                  label="Explorer view"
                  comboboxProps={{ withinPortal: false }}
                  value={view}
                  allowDeselect={false}
                  data={views}
                  onChange={(value) => {
                    if (value) setView(value);
                    setTarget(undefined);
                  }}
                />
              </Stack>
            </Popover.Dropdown>
          </Popover>
          {training && explorerMenu}
        </Group>
        <Group px={training ? 2 : "xs"} gap={4} wrap="nowrap" className={classes.shortcuts}>
          {training && clearTrainingScope && (
            <Group gap={4} wrap="nowrap" flex={1}>
              <Button
                size="compact-xs"
                variant={trainingPath ? "subtle" : "light"}
                leftSection={<IconBook size={14} />}
                onClick={clearTrainingScope}
              >
                Entire repertoire
              </Button>
              <Text size="xs" c="dimmed">
                {
                  trainingCounts(
                    chapters.find(
                      (source) => source.chapter === chapter && source.model === current,
                    ) ?? { chapter, model: current, deck: currentDeck },
                    current.tree,
                  ).eligible
                }{" "}
                lines
              </Text>
            </Group>
          )}
          {!searching &&
            sourcePrefs.bookmarks.some((saved) =>
              chapters.some(
                (source) => source.chapter === saved.chapter && source.model.byId.has(saved.id),
              ),
            ) && (
              <Button
                size="compact-xs"
                variant="subtle"
                leftSection={<IconPin size={14} />}
                aria-expanded={!sourcePrefs.pinnedCollapsed}
                onClick={() =>
                  update(
                    (previous) => ({ ...previous, pinnedCollapsed: !previous.pinnedCollapsed }),
                    sourceFile.path,
                  )
                }
              >
                Pinned
              </Button>
            )}
        </Group>
        {(target || searching || busy || problem) && (
          <Group px="xs" gap={5} wrap="nowrap">
            <Text size="xs" c={problem ? "red" : "dimmed"} role="status" truncate>
              {problem ||
                busy ||
                (target ? `${rows.length} saved occurrences` : `${rows.length} results`)}
            </Text>
            {busy && (
              <Button
                size="compact-xs"
                variant="subtle"
                onClick={() => {
                  load.current?.abort();
                  setBusy("");
                }}
              >
                Cancel
              </Button>
            )}
            {searching && (
              <Button size="compact-xs" variant="subtle" onClick={clearSearch}>
                Hierarchy
              </Button>
            )}
          </Group>
        )}
        {rename && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              update(
                (prev) => ({
                  ...prev,
                  names: { ...prev.names, [rename.key]: rename.title.trim() },
                }),
                sourceFile.path,
              );
              setRename(undefined);
            }}
          >
            <Group px="xs" wrap="nowrap" gap={5}>
              <Input
                flex={1}
                size="xs"
                autoFocus
                aria-label="Custom group name"
                placeholder="Leave blank for the opening name"
                value={rename.title}
                onChange={(e) => setRename({ ...rename, title: e.currentTarget.value })}
              />
              <Button type="submit" size="compact-xs">
                Save
              </Button>
              <Button size="compact-xs" variant="subtle" onClick={() => setRename(undefined)}>
                Cancel
              </Button>
            </Group>
          </form>
        )}
        <Box
          ref={viewport}
          className={classes.viewport}
          aria-label="Saved variations"
          role="region"
        >
          <Box pos="relative" h={list.getTotalSize()}>
            {list.getVirtualItems().map((item) => {
              const row = rows[item.index];
              const { entry, source, depth, pinned } = row;
              const key = keyFor(source, entry);
              const group = (row.projected?.children ?? entry.children).length > 0;
              const initialExpansion =
                sourcePrefs.chapterExpansion?.[source.chapter] ?? depth === 0;
              const expanded = sourcePrefs.expanded[key] ?? initialExpansion;
              const card = entry.lineId ? source.deck?.get(entry.lineId) : undefined;
              const counts = trainingCounts(source, entry);
              const isScope =
                sourceFile.path === file.path &&
                source.chapter === chapter &&
                !!trainingPath &&
                trainingPath.length === entry.path.length &&
                within(trainingPath, entry.path);
              const isCurrent = item.index === highlighted;
              const pinnedDetail = pinnedDetails.get(row);
              return (
                <Group
                  key={item.key}
                  gap={3}
                  wrap="nowrap"
                  align="center"
                  data-index={item.index}
                  ref={list.measureElement}
                  className={classes.row}
                  data-current={isCurrent || undefined}
                  data-scope={isScope || undefined}
                  data-pinned={pinned || undefined}
                  style={{
                    transform: `translateY(${item.start}px)`,
                    paddingInlineStart: 5 + Math.min(depth, 10) * 12,
                  }}
                >
                  {group && !searching && !pinned ? (
                    <ActionIcon
                      variant="subtle"
                      size="sm"
                      aria-label={`${expanded ? "Collapse" : "Expand"} ${nameOf(row) || entry.name}`}
                      aria-expanded={expanded}
                      onClick={() => toggle(key, initialExpansion)}
                    >
                      {expanded ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                    </ActionIcon>
                  ) : (
                    <Box w={22}>{pinned && <IconPin size={14} />}</Box>
                  )}
                  <UnstyledButton
                    className={classes.study}
                    tabIndex={pinned || item.index === focusIndex ? 0 : -1}
                    aria-current={isCurrent ? "location" : undefined}
                    data-explorer-row={key}
                    data-explorer-focus={item.key}
                    onFocus={() => setActiveId(displayKey(row))}
                    aria-label={`Study ${nameOf(row) || entry.name}, ${pinnedDetail ? pinnedDetail + ", " : ""}${entry.notation}`}
                    onClick={() => void perform(row, "study")}
                    onKeyDown={(e) => {
                      if (
                        ![
                          "ArrowDown",
                          "ArrowUp",
                          "ArrowLeft",
                          "ArrowRight",
                          "Home",
                          "End",
                        ].includes(e.key)
                      )
                        return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.key === "ArrowDown") focusRow(item.index + 1);
                      if (e.key === "ArrowUp") focusRow(item.index - 1);
                      if (e.key === "Home") focusRow(0);
                      if (e.key === "End") focusRow(rows.length - 1);
                      if (
                        !searching &&
                        !pinned &&
                        group &&
                        ((e.key === "ArrowLeft" && expanded) ||
                          (e.key === "ArrowRight" && !expanded))
                      )
                        toggle(key, initialExpansion);
                    }}
                  >
                    <Text
                      size="sm"
                      fw={group ? 600 : 500}
                      truncate
                      title={nameOf(row) || entry.name}
                    >
                      {nameOf(row) || entry.name}
                    </Text>
                    {pinnedDetail && (
                      <Text
                        size="xs"
                        c="dimmed"
                        truncate
                        title={entry.notation || pinnedDetail}
                        data-pinned-detail
                      >
                        {pinnedDetail}
                      </Text>
                    )}
                    {(hierarchyMode === "detailed" || searching) && (
                      <Text size="xs" c="dimmed" truncate title={entry.notation}>
                        {[
                          row.projected?.opening,
                          row.projected?.eco ?? entry.eco,
                          searching &&
                            `${source.chapter + 1}. ${displayChapterTitle(source.model)}`,
                          group && !searching && `${entry.end - entry.start} saved lines`,
                          counts &&
                            source.deck &&
                            `${counts.eligible} training · ${counts.due} due · ${counts.practised} practised`,
                          isScope && "Training scope",
                          entry.lineId &&
                            source.deck &&
                            status(card, now).replace("Practiced", "Practised"),
                          entry.lineId && entry.manual && "Manual only",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    )}
                    {searching && entry.notation && (
                      <Text size="xs" ff="monospace" truncate title={entry.notation}>
                        {entry.path.length > 5
                          ? "… " + entry.notation.split(" ").slice(-5).join(" ")
                          : entry.notation}
                      </Text>
                    )}
                  </UnstyledButton>
                  {hierarchyMode !== "detailed" && !searching && (
                    <Text
                      size="xs"
                      c="dimmed"
                      className={classes.lineCount}
                      title={`${entry.eco ?? ""} · ${counts.due} due · ${counts.practised} practised`}
                    >
                      {counts.eligible} {counts.eligible === 1 ? "line" : "lines"}
                    </Text>
                  )}
                  {training && counts.eligible > 0 && (
                    <Tooltip label="Use as training scope">
                      <ActionIcon
                        variant={isScope ? "light" : "subtle"}
                        size="sm"
                        aria-label={`Set training scope to ${nameOf(row) || entry.name}`}
                        aria-pressed={isScope}
                        disabled={acting}
                        onClick={() => void perform(row, "scope")}
                      >
                        <IconTarget size={15} />
                      </ActionIcon>
                    </Tooltip>
                  )}
                  <Tooltip label={bookmarked.has(key) ? "Remove bookmark" : "Bookmark variation"}>
                    <ActionIcon
                      variant="subtle"
                      size="sm"
                      aria-label={bookmarked.has(key) ? "Remove bookmark" : "Bookmark variation"}
                      aria-pressed={bookmarked.has(key)}
                      onClick={() => bookmark(row)}
                    >
                      {bookmarked.has(key) ? (
                        <IconBookmarkFilled size={15} />
                      ) : (
                        <IconBookmark size={15} />
                      )}
                    </ActionIcon>
                  </Tooltip>
                  <Menu position="bottom-end" withinPortal>
                    <Menu.Target>
                      <ActionIcon
                        variant="subtle"
                        size="sm"
                        aria-label={`Actions for ${nameOf(row) || entry.name}`}
                      >
                        <IconDots size={16} />
                      </ActionIcon>
                    </Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Item disabled={acting} onClick={() => void perform(row, "study")}>
                        Study variation
                      </Menu.Item>
                      {(entry.lineId || !!counts?.eligible) && (
                        <Menu.Item disabled={acting} onClick={() => void perform(row, "scope")}>
                          Set Lines training scope
                        </Menu.Item>
                      )}
                      {entry.lineId && (
                        <Menu.Item disabled={acting} onClick={() => void perform(row, "line")}>
                          Train this line
                        </Menu.Item>
                      )}
                      {group && (
                        <>
                          <Menu.Item
                            disabled={acting || entry.end <= entry.start}
                            onClick={() => void perform(row, "branch")}
                          >
                            Train this branch
                          </Menu.Item>
                          <Menu.Item
                            disabled={acting || !counts?.due}
                            onClick={() => void perform(row, "due")}
                          >
                            Review due lines in this branch
                          </Menu.Item>
                          <Menu.Item
                            onClick={() => setRename({ key, title: sourcePrefs.names[key] ?? "" })}
                          >
                            Rename group
                          </Menu.Item>
                        </>
                      )}
                      <Menu.Item
                        disabled={!entry.positionKey}
                        onClick={() => {
                          clearSearch();
                          setTarget(entry.positionKey);
                        }}
                      >
                        Find transpositions
                      </Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                </Group>
              );
            })}
          </Box>
          {!rows.length && !busy && (
            <Text size="xs" c="dimmed" p="xs">
              No matching saved variations.
            </Text>
          )}
        </Box>
      </Stack>
    </Paper>
  );
}
