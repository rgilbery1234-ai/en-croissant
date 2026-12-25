import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { describe, expect, it } from "vitest";
import { playedMoveRows, playedOpening } from "./presentation";

function trail(moves: string[]) {
    const board = Chess.default();
    return [
        { san: null as string | null, fen: makeFen(board.toSetup()) },
        ...moves.map((san) => {
            board.play(parseSan(board, san)!);
            return { san, fen: makeFen(board.toSetup()) };
        }),
    ];
}

const french = { name: "French Defense", eco: "C00" };
const winawer = { name: "French Defense: Winawer Variation", eco: "C15" };
const book = new Map([
    ["e4 e6", french],
    ["e4 e6 d4 d5 nc3 bb4", winawer],
]);
const positions = trail(["e4", "e6", "d4", "d5", "Nc3", "Bb4", "e5"]);

describe("line practice presentation", () => {
    it("shows the current opening without naming an unplayed continuation", () => {
        expect(playedOpening(positions, 0, book)).toBeUndefined();
        expect(playedOpening(positions, 5, book)).toEqual(french);
        expect(playedOpening(positions, 6, book)).toEqual(winawer);
        expect(playedOpening(positions, 7, book)).toEqual(winawer);
    });

    it("shows only played moves and numbers a drill beginning on Black's turn correctly", () => {
        expect(playedMoveRows(positions, 4, 4)).toEqual([]);
        expect(playedMoveRows(positions, 4, 5)).toEqual([{ number: 3, white: "Nc3" }]);
        expect(playedMoveRows(positions, 5, 7)).toEqual([
            { number: 3, black: "Bb4" },
            { number: 4, white: "e5" },
        ]);
    });
});
