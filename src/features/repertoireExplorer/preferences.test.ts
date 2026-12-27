import { createStore } from "jotai";
import { beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
});

it("defaults to Simplified and remembers Detailed in a fresh application store", async () => {
    const { hierarchyModeAtom } = await import("./preferences");
    const initial = createStore();
    expect(initial.get(hierarchyModeAtom)).toBe("simplified");
    initial.set(hierarchyModeAtom, "detailed");

    vi.resetModules();
    const fresh = await import("./preferences");
    expect(createStore().get(fresh.hierarchyModeAtom)).toBe("detailed");
});

it("uses Simplified with an existing Explorer profile and keeps saved entries intact", async () => {
    const { explorerPreferences, hierarchyModeAtom, locationKey } = await import("./preferences");
    const key = locationKey(0, "saved-position");
    const profile = {
        "French.pgn": {
            expanded: { [key]: true },
            names: { [key]: "My Winawer group" },
            bookmarks: [{ chapter: 0, id: "saved-position" }],
            recent: [{ chapter: 0, id: "saved-position" }],
        },
    };
    localStorage.setItem("repertoire-explorer-v1", JSON.stringify(profile));
    const store = createStore();
    const unsubscribe = store.sub(explorerPreferences, () => {});
    expect(store.get(hierarchyModeAtom)).toBe("simplified");
    expect(store.get(explorerPreferences)).toEqual(profile);
    store.set(hierarchyModeAtom, "detailed");
    store.set(hierarchyModeAtom, "simplified");
    expect(localStorage.getItem("repertoire-explorer-v1")).toBe(JSON.stringify(profile));
    unsubscribe();
});

it("preserves pre-existing bookmark order and identities when pin visibility changes", async () => {
    const file = "French.pgn";
    const bookmarks = [
        { chapter: 0, id: "branch" },
        { chapter: 3, id: "line" },
    ];
    const profile = { [file]: { bookmarks, names: {}, recent: [], expanded: {} } };
    localStorage.setItem("repertoire-explorer-v1", JSON.stringify(profile));
    const { explorerPreferences } = await import("./preferences");
    const store = createStore();
    expect(store.get(explorerPreferences)[file].pinnedCollapsed).toBeUndefined();
    store.set(explorerPreferences, { [file]: { ...profile[file], pinnedCollapsed: true } });

    vi.resetModules();
    const fresh = await import("./preferences");
    expect(createStore().get(fresh.explorerPreferences)[file]).toEqual({
        ...profile[file],
        pinnedCollapsed: true,
    });
});
