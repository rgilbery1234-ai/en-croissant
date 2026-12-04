import { Chessground as NativeChessground } from "@lichess-org/chessground";
import type { Api } from "@lichess-org/chessground/api";
import type { Config } from "@lichess-org/chessground/config";
import { Box } from "@mantine/core";
import { useAtomValue } from "jotai";
import { type Ref, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { boardImageAtom, moveMethodAtom, pieceAnimationAtom } from "@/state/atoms";

const BOARD_COORDINATE_COLORS: Record<string, { white: string; black: string }> = {
  blue: { white: "#dee3e6", black: "#788a94" },
  blue2: { white: "#97b2c7", black: "#546f82" },
  blue3: { white: "#d9e0e6", black: "#315991" },
  "blue-marble": { white: "#eae6dd", black: "#7c7f87" },
  canvas2: { white: "#d7daeb", black: "#547388" },
  wood: { white: "#d8a45b", black: "#9b4d0f" },
  wood2: { white: "#a38b5d", black: "#6c5017" },
  wood3: { white: "#d0ceca", black: "#755839" },
  wood4: { white: "#caaf7d", black: "#7b5330" },
  maple: { white: "#e8ceab", black: "#bc7944" },
  maple2: { white: "#e2c89f", black: "#963" },
  leather: { white: "#d1d1c9", black: "#c28e16" },
  green: { white: "#ffd", black: "#6d8753" },
  brown: { white: "#f0d9b5", black: "#946f51" },
  "pink-pyramid": { white: "#e8e9b7", black: "#ed7272" },
  marble: { white: "#93ab91", black: "#4f644e" },
  "green-plastic": { white: "#f2f9bb", black: "#59935d" },
  grey: { white: "#b8b8b8", black: "#7d7d7d" },
  metal: { white: "#c9c9c9", black: "#727272" },
  olive: { white: "#b8b19f", black: "#6d6655" },
  newspaper: { white: "#fff", black: "#8d8d8d" },
  purple: { white: "#9f90b0", black: "#7d4a8d" },
  "purple-diag": { white: "#e5daf0", black: "#957ab0" },
  ic: { white: "#ececec", black: "#c1c18e" },
  horsey: { white: "#f0d9b5", black: "#946f51" },
  gray: { white: "#e9ecef", black: "#868e96" },
};

function getBoardCoordinateColors(boardImage: string): {
  white: string;
  black: string;
} {
  const boardKey = boardImage.replace(/\.[^/.]+$/, "");
  return (
    BOARD_COORDINATE_COLORS[boardKey] ?? {
      white: "rgba(255, 255, 255, 0.8)",
      black: "rgba(72, 72, 72, 0.8)",
    }
  );
}

export interface ChessgroundRef {
  playPremove: () => boolean;
  cancelPremove: () => void;
}

interface ChessgroundProps extends Config {
  setBoardFen?: (fen: string) => void;
  ref?: Ref<ChessgroundRef>;
}

export function Chessground({ ref, ...props }: ChessgroundProps) {
  const api = useRef<Api | null>(null);
  const lastFen = useRef<string>(undefined);

  const boardRef = useRef<HTMLDivElement>(null);

  const moveMethod = useAtomValue(moveMethodAtom);
  const animation = useAtomValue(pieceAnimationAtom);

  useImperativeHandle(
    ref,
    () => ({
      playPremove: () => api.current?.playPremove() ?? false,
      cancelPremove: () => api.current?.cancelPremove(),
    }),
    [],
  );

  useLayoutEffect(
    () => () => {
      api.current?.destroy();
      api.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    const element = boardRef.current;
    if (!element) return;

    const { fen, ...options } = props;
    const config: Config = {
      ...options,
      animation: {
        enabled: animation.enabled && props.animation?.enabled !== false,
        duration: Math.min(350, Math.max(50, animation.duration || 200)),
      },
      events: {
        ...props.events,
        change: () => {
          if (api.current) props.setBoardFen?.(api.current.getFen());
        },
      },
      draggable: { ...props.draggable, enabled: moveMethod !== "select" },
      selectable: { ...props.selectable, enabled: moveMethod !== "drag" },
    };
    if (!api.current) {
      api.current = NativeChessground(element, { ...config, fen, addDimensionsCssVarsTo: element });
    } else {
      // Engine or sidebar renders can update settings without resetting the pieces
      // and animation. A local drag that changed the pieces still needs reconciliation.
      const sameBoard =
        fen === lastFen.current && (fen == null || api.current.getFen() === fen.split(" ", 1)[0]);
      api.current.set(sameBoard ? config : { ...config, fen });
      // Setting a FEN also clears transient drawings. Keep that behavior when
      // the position already matches and the saved drawings are in autoShapes.
      if (sameBoard && fen && api.current.state.drawable.shapes.length) {
        api.current.setShapes(props.drawable?.shapes ?? []);
      }
    }
    lastFen.current = fen;
  }, [props, moveMethod, animation]);

  const boardImage = useAtomValue(boardImageAtom);
  const boardCoordColors = getBoardCoordinateColors(boardImage);

  return (
    <Box
      style={{
        aspectRatio: 1,
        width: "100%",
        "--board-image": `url('/board/${boardImage}')`,
        "--board-coord-color-white": boardCoordColors.white,
        "--board-coord-color-black": boardCoordColors.black,
      }}
      ref={boardRef}
    />
  );
}
