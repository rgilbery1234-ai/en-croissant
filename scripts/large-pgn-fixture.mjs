import assert from "node:assert/strict";
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { parsePgn } from "chessops/pgn";
import { makeSan, parseSan } from "chessops/san";

const mainLine =
  "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 c4 c6 cxb5";
const italianLine = "Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O";

export function largePgn(variationCount) {
  let seed = 19705;
  let moveCount = 0;
  function pick(length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % length;
  }
  const root = { board: Chess.default(), children: [], ply: 0 };
  const branchable = [];
  function append(parent, move) {
    assert.ok(move);
    const san = makeSan(parent.board, move);
    const board = parent.board.clone();
    board.play(move);
    const node = { san, board, children: [], ply: parent.ply + 1, id: ++moveCount };
    if (!parent.children.length && parent.ply >= 6 && parent.ply < 32) branchable.push(parent);
    parent.children.push(node);
    return node;
  }
  function playLine(parent, line) {
    return line.split(" ").map((san) => (parent = append(parent, parseSan(parent.board, san))));
  }
  const main = playLine(root, mainLine);
  const italian = playLine(main[3], italianLine);
  function unusedMoves(node) {
    const saved = new Set(node.children.map((child) => child.san));
    const moves = [];
    for (const [from, destinations] of node.board.allDests()) {
      for (const to of destinations) {
        const move = { from, to };
        if (node.board.board.getRole(from) === "pawn" && (to < 8 || to >= 56))
          move.promotion = "queen";
        if (!saved.has(makeSan(node.board, move))) moves.push(move);
      }
    }
    return moves;
  }
  for (let branch = 1; branch < variationCount; branch++) {
    let parent = branchable[pick(branchable.length)];
    let moves = unusedMoves(parent);
    while (!moves.length) {
      branchable.splice(branchable.indexOf(parent), 1);
      parent = branchable[pick(branchable.length)];
      moves = unusedMoves(parent);
    }
    let node = append(parent, moves[pick(moves.length)]);
    const extra = 3 + pick(5);
    for (let i = 0; i < extra; i++) {
      const next = unusedMoves(node);
      if (!next.length) break;
      node = append(node, next[pick(next.length)]);
    }
  }
  function writeMove(node) {
    const number = Math.ceil(node.ply / 2);
    const dots = node.ply % 2 ? "." : "...";
    return [
      number + dots,
      node.san,
      node.id % 7 === 0 ? "$1" : "",
      node.id % 11 === 0 ? "{Bench note " + node.id + " [%cal Ge2e4]}" : "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  function writeChildren(node) {
    if (!node.children.length) return "";
    const [main, ...sides] = node.children;
    const variations = sides.map((side) => "(" + writeMove(side) + writeChildren(side) + ")");
    return " " + [writeMove(main), ...variations].join(" ") + writeChildren(main);
  }
  const source =
    '[Event "Large PGN benchmark"]\n[White "White"]\n[Black "Black"]\n[Result "*"]\n\n' +
    writeChildren(root).trim() +
    " *\n";
  const [game] = parsePgn(source);
  let parsedMoves = 0;
  let parsedVariations = 0;
  function verify(node, board) {
    parsedVariations += Math.max(0, node.children.length - 1);
    for (const child of node.children) {
      const next = board.clone();
      const move = parseSan(next, child.data.san);
      assert.ok(move, child.data.san);
      next.play(move);
      parsedMoves++;
      verify(child, next);
    }
  }
  verify(game.moves, Chess.default());
  assert.equal(parsedMoves, moveCount);
  assert.equal(parsedVariations, variationCount);
  const placement = (node) => makeFen(node.board.toSetup()).split(" ")[0];
  return {
    source,
    moveCount,
    mainFens: [root, ...main].map(placement),
    italianFen: placement(italian[0]),
  };
}
