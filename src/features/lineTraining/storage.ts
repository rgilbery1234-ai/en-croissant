import type { Color } from "chessops";
import type { Deck, LineCard, review } from "./lines";

export type Review = ReturnType<typeof review>;
export function deckKey(file: string, chapter: number, side: Color) {
    return JSON.stringify([file, chapter, side]);
}

// Independent of the Classic localStorage quota. Dates survive structured cloning.
// No orphan cleanup: temporarily deleting a branch must not discard its schedule.
let database: Promise<IDBDatabase> | undefined;
function open() {
    database ??= new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("chessora-line-practice", 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            db.createObjectStore("cards", { keyPath: ["scope", "id"] }).createIndex(
                "scope",
                "scope",
            );
            db.createObjectStore("reviews", { autoIncrement: true }).createIndex("scope", "scope");
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
            database = undefined;
            reject(request.error);
        };
    });
    return database;
}

async function read<T>(table: string, scope: string) {
    const db = await open();
    return new Promise<T[]>((resolve, reject) => {
        const request = db.transaction(table).objectStore(table).index("scope").getAll(scope);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

export async function loadDeck(scope: string): Promise<Deck> {
    const rows = await read<{ id: string; entry: LineCard }>("cards", scope);
    return new Map(rows.map((row) => [row.id, row.entry]));
}
export function loadLogs(scope: string) {
    return read<Review["record"]>("reviews", scope);
}

export async function loadRecentMisses(scope: string, limit = 30) {
    const db = await open();
    return new Promise<Map<string, number>>((resolve, reject) => {
        const misses = new Map<string, number>();
        const request = db
            .transaction("reviews")
            .objectStore("reviews")
            .index("scope")
            .openCursor(scope, "prev");
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor || misses.size >= limit) {
                resolve(misses);
                return;
            }
            const record: Review["record"] = cursor.value;
            if (record.log.rating === 1 && !misses.has(record.id)) {
                misses.set(record.id, +record.log.review);
            }
            cursor.continue();
        };
        request.onerror = () => reject(request.error);
    });
}

export async function saveReview(
    scope: string,
    { entry, record }: Review,
    checkpoint?: Checkpoint | null,
) {
    const db = await open();
    return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["cards", "reviews"], "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () =>
            reject(tx.error ?? new Error("Line changed in another session. Reopen Practice."));
        const cards = tx.objectStore("cards");
        const current = cards.get([scope, record.id]);
        current.onsuccess = () => {
            if ((current.result?.entry.card.reps ?? 0) + 1 !== entry.card.reps) {
                tx.abort();
                return;
            }
            cards.put({ scope, id: record.id, entry });
            tx.objectStore("reviews").add({ ...record, scope });
            if (checkpoint !== undefined) writeCheckpoint(cards, scope, checkpoint);
        };
    });
}

type SavedCard = { scope: string; id: string; entry: LineCard };
type SavedReview = Review["record"] & { scope: string };
type ResetBackup = { cards: SavedCard[]; reviews: SavedReview[] };
type MatchesLine = (scope: string, id: string) => boolean;
const backups = (file: string) => JSON.stringify(["line-reset-backups", file]);

async function editLineProgress<T>(
    edit: (
        cards: IDBObjectStore,
        reviews: IDBObjectStore,
        setResult: (result: T) => void,
        abort: (message: string) => void,
    ) => void,
) {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
        let result: T;
        let error: string | undefined;
        const tx = db.transaction(["cards", "reviews"], "readwrite");
        tx.onabort = () =>
            reject(tx.error ?? new Error(error ?? "Line progress could not be changed."));
        tx.oncomplete = () => resolve(result);
        edit(
            tx.objectStore("cards"),
            tx.objectStore("reviews"),
            (value) => {
                result = value;
            },
            (message) => {
                error = message;
                tx.abort();
            },
        );
    });
}

function scanScope(
    store: IDBObjectStore,
    file: string,
    scope: string | undefined,
    visit: (cursor: IDBCursorWithValue) => void,
    finish?: () => void,
) {
    // Scope is JSON with the file as its first element. Use the index to avoid
    // walking histories for other files or archived resets.
    const prefix = JSON.stringify([file]).slice(0, -1) + ",";
    const range = scope ?? IDBKeyRange.bound(prefix, prefix + "\uffff");
    const request = store.index("scope").openCursor(range);
    request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return finish?.();
        visit(cursor);
        cursor.continue();
    };
}

export function countResetLines(file: string, scope: string | undefined, matches: MatchesLine) {
    return editLineProgress<number>((cards, reviews, done) => {
        const ids = new Set<string>();
        const count = ({ value }: IDBCursorWithValue) => {
            if (matches(value.scope, value.id)) ids.add(JSON.stringify([value.scope, value.id]));
            done(ids.size);
        };
        done(0);
        scanScope(cards, file, scope, count);
        scanScope(reviews, file, scope, count);
    });
}

export function resetLineProgress(
    file: string,
    scope: string | undefined,
    matches: MatchesLine,
    count: number,
) {
    return editLineProgress<void>((cards, reviews, done, abort) => {
        const backup: ResetBackup = { cards: [], reviews: [] };
        const ids = new Set<string>();
        const collect = (rows: SavedCard[] | SavedReview[]) => (cursor: IDBCursorWithValue) => {
            const row = cursor.value;
            if (!matches(row.scope, row.id)) return;
            ids.add(JSON.stringify([row.scope, row.id]));
            rows.push(row);
            cursor.delete();
        };
        scanScope(cards, file, scope, collect(backup.cards), () =>
            scanScope(reviews, file, scope, collect(backup.reviews), () => {
                if (ids.size !== count || !count)
                    return abort(
                        "Line progress changed. Reopen Reset lines to confirm the new count.",
                    );
                cards.put({
                    ...backup,
                    scope: backups(file),
                    id: Date.now().toString().padStart(16, "0") + ":" + crypto.randomUUID(),
                });
                done(undefined);
            }),
        );
    });
}

export type Checkpoint = {
    version: 1;
    current: string;
    remaining: string[];
    original: string[];
    reviewed: string[];
    missed: string[];
    total: number;
    number: number;
    elapsed: number;
    branch?: string[];
    settings: import("./lines").Settings;
    anchor: string[];
};
const checkpointScope = "line-session-checkpoints-v1";
function writeCheckpoint(cards: IDBObjectStore, scope: string, checkpoint: Checkpoint | null) {
    if (checkpoint) cards.put({ scope: checkpointScope, id: scope, checkpoint });
    else cards.delete([checkpointScope, scope]);
}
export async function loadCheckpoint(scope: string) {
    const db = await open();
    return new Promise<Checkpoint | undefined>((resolve, reject) => {
        const request = db.transaction("cards").objectStore("cards").get([checkpointScope, scope]);
        request.onsuccess = () => resolve(request.result?.checkpoint);
        request.onerror = () => reject(request.error);
    });
}
export function saveCheckpoint(scope: string, checkpoint: Checkpoint | null) {
    return editLineProgress<void>((cards, _reviews, done) => {
        writeCheckpoint(cards, scope, checkpoint);
        done(undefined);
    });
}

type LinePreference = import("./lines").Settings;
const linePreferencesScope = "line-preferences-v1";
type PreferenceRow =
    | { scope: typeof linePreferencesScope; id: "settings"; value: LinePreference }
    | { scope: typeof linePreferencesScope; id: string; value: string[] };

export function saveLinePreference(
    row: Omit<Extract<PreferenceRow, { id: "settings" }>, "scope">,
): Promise<void>;
export function saveLinePreference(row: { id: string; value: string[] }): Promise<void>;
export function saveLinePreference(row: { id: string; value: LinePreference | string[] }) {
    return editLineProgress<void>((cards, _reviews, done) => {
        cards.put({ scope: linePreferencesScope, ...row });
        done(undefined);
    });
}

export async function loadLinePreferences(scope: string) {
    const db = await open();
    return new Promise<{ settings?: LinePreference; branch?: string[] }>((resolve, reject) => {
        const tx = db.transaction("cards");
        const cards = tx.objectStore("cards");
        const settings = cards.get([linePreferencesScope, "settings"]);
        const branch = cards.get([linePreferencesScope, scope]);
        tx.oncomplete = () =>
            resolve({ settings: settings.result?.value, branch: branch.result?.value });
        tx.onabort = () => reject(tx.error);
    });
}
