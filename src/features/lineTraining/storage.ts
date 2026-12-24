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

export async function saveReview(scope: string, { entry, record }: Review) {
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
        };
    });
}
