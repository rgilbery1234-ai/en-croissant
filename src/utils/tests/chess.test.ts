import { expect, test, vi } from "vitest";
import { commands } from "@/bindings";
import { ANNOTATION_INFO, type Annotation, NAG_INFO } from "../annotation";
import { getMoveText, hasMorePriority, parsePGN } from "../chess";

test("keeps old PGN training tags as comments alongside notes, NAGs and arrows", async () => {
    const lexer = vi.spyOn(commands, "lexPgn").mockResolvedValue({
        status: "ok",
        data: [
            { type: "San", value: "e4" },
            { type: "Nag", value: "$5" },
            { type: "Nag", value: "$14" },
            { type: "Comment", value: "Opening note [%cal Ge2e4]" },
            { type: "Comment", value: "[%chessora_training alternative]" },
        ],
    });
    try {
        const { root } = await parsePGN(
            "1. e4!? $14 {Opening note [%cal Ge2e4]} {[%chessora_training alternative]}",
        );
        const move = root.children[0];
        expect(move.comment).toBe("Opening note\n[%chessora_training alternative]");
        expect(getMoveText(move, { glyphs: true, comments: true, extraMarkups: true })).toBe(
            "1. e4!? $14 {[%cal Ge2e4]Opening note\n[%chessora_training alternative]} ",
        );
    } finally {
        lexer.mockRestore();
    }
});

test("NAGs are consistent", () => {
    for (const k of Object.keys(ANNOTATION_INFO)) {
        if (k === "") continue;
        const nag = ANNOTATION_INFO[k as Annotation].nag!;
        expect(NAG_INFO.get(`$${nag}`)).toBe(k);
    }
});

test("priority comparison", () => {
    expect(hasMorePriority([0, 0], [0])).toBe(false);
    expect(hasMorePriority([0], [0, 0])).toBe(true);
    expect(hasMorePriority([0], [1])).toBe(true);
    expect(hasMorePriority([1], [0])).toBe(false);
    expect(hasMorePriority([0, 0], [0, 1])).toBe(true);
    expect(hasMorePriority([0, 1], [0, 0])).toBe(false);
    expect(hasMorePriority([0, 1], [0, 2])).toBe(true);
    expect(hasMorePriority([0, 2], [0, 1])).toBe(false);
});
