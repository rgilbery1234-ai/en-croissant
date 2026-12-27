import type { SyncStorage, SyncStringStorage } from "jotai/vanilla/utils/atomWithStorage";
import type { ReviewLog } from "ts-fsrs";
import { z } from "zod";
import { type Position, positionSchema } from "@/components/files/opening";
import { createZodStorage } from "./utils";

const positionsSchema = positionSchema.array() as unknown as z.ZodType<Position[]>;
const deckSchema = z.object({
    positions: positionsSchema,
    archivedPositions: positionsSchema.optional(),
    logs: z.object({ fen: z.string() }).passthrough().array() as unknown as z.ZodType<
        PracticeData["logs"]
    >,
});

export type PracticeData = {
    positions: Position[];
    archivedPositions?: Position[];
    logs: (ReviewLog & { fen: string; answer?: string })[];
};

export function createPracticeStorage(storage: SyncStringStorage): SyncStorage<PracticeData> {
    const deckStorage = createZodStorage(deckSchema, storage);
    const archiveKey = (key: string) => `fsrs-archive-v1:${key}`;
    const backupKey = (key: string) => `fsrs-before-transpositions-v1:${key}`;

    return {
        getItem(key, initialValue) {
            const deck = deckStorage.getItem(key, initialValue);
            const archived = storage.getItem(archiveKey(key));
            if (archived === null || deck.archivedPositions) return deck;
            try {
                // v0.16.6 drops unknown fields from the live deck when it opens it.
                const parsed = positionsSchema.parse(JSON.parse(archived));
                return { ...deck, archivedPositions: parsed };
            } catch {
                return deck;
            }
        },
        setItem(key, value) {
            if (value.archivedPositions) {
                const snapshotKey = backupKey(key);
                if (storage.getItem(snapshotKey) === null) {
                    const original = deckStorage.getItem(key, { positions: [], logs: [] });
                    if (original.positions.length) {
                        storage.setItem(snapshotKey, JSON.stringify(original.positions));
                    }
                }
                const serialized = JSON.stringify(value.archivedPositions);
                const archivedKey = archiveKey(key);
                if (storage.getItem(archivedKey) !== serialized) {
                    storage.setItem(archivedKey, serialized);
                }
            }
            // Both recovery writes must succeed before replacing the existing deck.
            deckStorage.setItem(key, value);
        },
        removeItem(key) {
            storage.removeItem(archiveKey(key));
            deckStorage.removeItem(key);
        },
    };
}
