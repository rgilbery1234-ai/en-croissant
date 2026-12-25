import { atomWithStorage } from "jotai/utils";

export type SavedLocation = { id: string; chapter: number };
export type Preferences = {
    expanded: Record<string, boolean>;
    chapterExpansion?: Record<number, boolean>;
    names: Record<string, string>;
    bookmarks: SavedLocation[];
    pinnedCollapsed?: boolean;
    recent: SavedLocation[];
};

export const emptyPreferences: Preferences = {
    expanded: {},
    names: {},
    bookmarks: [],
    recent: [],
};

export const explorerPreferences = atomWithStorage<Record<string, Preferences>>(
    "repertoire-explorer-v1",
    {},
    undefined,
    { getOnInit: true },
);

export const locationKey = (chapter: number, id: string) => JSON.stringify([chapter, id]);

// Keep existing Explorer profile data readable in earlier releases.
export const hierarchyModeAtom = atomWithStorage<import("./hierarchy").HierarchyMode>(
    "repertoire-explorer-hierarchy-v1",
    "simplified",
    undefined,
    { getOnInit: true },
);
