import { type Chapter, type Entry, normalize, type Opening } from "./catalog";

export type HierarchyMode = "simplified" | "detailed";

export type HierarchyRow = {
    entry: Entry;
    first: Entry;
    name: string;
    eco?: string;
    opening?: string;
    children: HierarchyRow[];
};

type Options = { customName: (entry: Entry) => string | undefined; reveal?: string };

const moveLabel = (entry: Entry) => entry.notation.split(" ").at(-1);
const openingLabel = (name: string) => name.replace(/:\s*(?:normal|main) variation$/i, "");

function preferOpening(best: Opening | undefined, candidate: Opening | undefined) {
    if (!candidate || candidate === best) return best;
    if (
        best &&
        normalize(openingLabel(best.name)).startsWith(normalize(openingLabel(candidate.name)) + ":")
    )
        return best;
    return candidate;
}

function sharedOpening(entry: Entry) {
    let best = entry.opening;
    while (entry.children.length === 1) {
        entry = entry.children[0];
        best = preferOpening(best, entry.opening);
    }
    return best;
}

export function displayChapterTitle(chapter: Chapter) {
    if (chapter.chapterTitle !== "Untitled chapter") return chapter.chapterTitle;
    return (
        chapter.chapterLabel ||
        openingLabel(sharedOpening(chapter.tree)?.name ?? "") ||
        chapter.chapterTitle
    );
}

// Project the outline only. Training, search and navigation continue to use the
// actual entries and their original saved line ranges and move-order IDs.
export function simplifiedHierarchy(
    chapter: Chapter,
    { customName, reveal }: Options,
): HierarchyRow {
    const protectedEntry = (entry: Entry) => entry.id === reveal || !!customName(entry)?.trim();

    function project(first: Entry, parentOpening?: string, chapterRoot = false): HierarchyRow {
        let end = first;
        let best = end.opening;
        while (!protectedEntry(end) && end.children.length === 1) {
            const child = end.children[0];
            if (child.start !== first.start || child.end !== first.end) break;
            // Keep the chapter identity and its separate line action, and keep
            // explicitly named or revealed positions addressable in the outline.
            if (chapterRoot && (!child.children.length || protectedEntry(child))) break;
            end = child;
            best = preferOpening(best, end.opening);
        }
        if (chapterRoot) best = sharedOpening(first);
        const entry = chapterRoot ? first : end;
        const detected = best ? openingLabel(best.name) : undefined;
        let name = customName(entry)?.trim();
        if (!name) {
            if (chapterRoot) {
                name =
                    chapter.chapterLabel ||
                    (chapter.chapterTitle === "Untitled chapter"
                        ? detected || displayChapterTitle(chapter)
                        : chapter.chapterTitle);
            } else if (
                detected &&
                parentOpening &&
                normalize(detected) === normalize(parentOpening)
            ) {
                name = moveLabel(first) || entry.name;
            } else if (
                detected &&
                parentOpening &&
                [":", ","].some((separator) =>
                    normalize(detected).startsWith(normalize(parentOpening) + separator),
                )
            ) {
                name = detected.slice(parentOpening.length + 1).trim();
            } else {
                name = detected || entry.name;
            }
        }
        const context = detected ?? parentOpening;
        const projects = end.children.map((child) => project(child, context));
        // A move-only fork is still a real PGN position. Promote its named
        // descendants in this outline and keep the exact position in Detailed,
        // move search, bookmarks and the active-position reveal.
        const children = projects.flatMap((child) => {
            if (
                protectedEntry(child.entry) ||
                protectedEntry(child.first) ||
                !child.children.length
            )
                return [child];
            const name = child.entry.opening && openingLabel(child.entry.opening.name);
            const generic = !name || (context && normalize(name) === normalize(context));
            return generic &&
                child.children.some(
                    (row) =>
                        row.entry.opening &&
                        normalize(openingLabel(row.entry.opening.name)) !==
                            normalize(context ?? ""),
                )
                ? child.children
                : [child];
        });
        const counts = new Map<string, number>();
        for (const child of children) {
            const key = normalize(child.name);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        for (const child of children) {
            if (!customName(child.entry)?.trim() && (counts.get(normalize(child.name)) ?? 0) > 1) {
                const move = moveLabel(child.first);
                if (move) child.name += ` · ${move}`;
            }
        }
        return {
            entry,
            first,
            name,
            eco: best?.eco ?? entry.eco,
            opening:
                chapterRoot && detected && !normalize(name).includes(normalize(detected))
                    ? detected
                    : undefined,
            children,
        };
    }
    return project(chapter.tree, undefined, true);
}
