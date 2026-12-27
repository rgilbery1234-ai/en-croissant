import { ActionIcon, Box, Menu, Portal, Text, Tooltip } from "@mantine/core";
import {
  IconArrowsJoin,
  IconChevronsUp,
  IconChevronUp,
  IconCopy,
  IconFlag,
  IconX,
} from "@tabler/icons-react";
import equal from "fast-deep-equal";
import { useAtomValue } from "jotai";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import Comment from "@/components/common/Comment";
import { currentTabAtom } from "@/state/atoms";
import type { Annotation } from "@/utils/annotation";
import { hasMorePriority, stripClock } from "@/utils/chess";
import { getTabFile } from "@/utils/tabs";
import MoveCell from "./MoveCell";
import type { createNotationSelection } from "./notationStore";
import { TreeStateContext } from "./TreeStateContext";

export const NotationContext = createContext<{
  subscribeToMove: ReturnType<typeof createNotationSelection>;
  transpositions: Map<string, number[]> | null;
} | null>(null);

function CompleteMoveCell({
  movePath,
  halfMoves,
  move,
  fen,
  comment,
  annotations,
  showComments,
  first,
  targetRef,
  tableLayout,
  scoreText,
}: {
  halfMoves: number;
  comment: string;
  annotations: Annotation[];
  showComments: boolean;
  move?: string | null;
  fen?: string;
  first?: boolean;
  movePath: number[];
  targetRef: React.RefObject<HTMLSpanElement | null>;
  tableLayout?: boolean;
  scoreText?: string;
}) {
  const store = useContext(TreeStateContext)!;
  const { subscribeToMove, transpositions } = useContext(NotationContext)!;
  const subscribe = useCallback(
    (listener: () => void) => subscribeToMove(movePath, listener),
    [movePath, subscribeToMove],
  );
  const isStart = useSyncExternalStore(subscribe, () =>
    equal(movePath, store.getState().headers.start),
  );
  const isCurrentVariation = useSyncExternalStore(subscribe, () =>
    equal(movePath, store.getState().position),
  );
  const target =
    fen && movePath.some((index) => index !== 0) ? transpositions?.get(stripClock(fen)) : undefined;

  const moveNumber = Math.ceil(halfMoves / 2);
  const isWhite = halfMoves % 2 === 1;
  const hasNumber = !tableLayout && halfMoves > 0 && (first || isWhite);
  const [open, setOpen] = useState(false);
  const currentTab = useAtomValue(currentTabAtom);
  const tabFile = getTabFile(currentTab);

  const { t } = useTranslation();

  const button = move && (
    <MoveCell
      move={move}
      annotations={annotations}
      isStart={isStart}
      isCurrentVariation={isCurrentVariation}
      onClick={() => store.getState().goToMove(movePath)}
      onContextMenu={(e: React.MouseEvent) => {
        e.preventDefault();
        setOpen((value) => !value);
      }}
      fullWidth={tableLayout}
      rightAccessory={
        tableLayout && scoreText ? (
          <Text component="span" size="xs" c="dimmed">
            {scoreText}
          </Text>
        ) : undefined
      }
    />
  );

  return (
    <>
      <Box
        ref={isCurrentVariation ? targetRef : undefined}
        component="span"
        style={{
          display: tableLayout ? "block" : "inline-block",
          marginLeft: hasNumber ? 6 : 0,
          fontSize: "80%",
          width: tableLayout ? "100%" : undefined,
        }}
      >
        {hasNumber && `${moveNumber.toString()}${isWhite ? "." : "..."}`}
        {open && button ? (
          <Menu opened={open} onChange={setOpen} width={200}>
            <Menu.Target>{button}</Menu.Target>

            <Portal>
              <Menu.Dropdown>
                {tabFile?.metadata.type === "repertoire" && (
                  <Menu.Item
                    leftSection={<IconFlag size="0.875rem" />}
                    onClick={() => store.getState().setStart(movePath)}
                  >
                    {t("Menu.MarkAsStart")}
                  </Menu.Item>
                )}
                <Menu.Item
                  leftSection={<IconChevronsUp size="0.875rem" />}
                  onClick={() => store.getState().promoteToMainline(movePath)}
                >
                  {t("Menu.PromoteToMainLine")}
                </Menu.Item>

                <Menu.Item
                  leftSection={<IconChevronUp size="0.875rem" />}
                  onClick={() => store.getState().promoteVariation(movePath)}
                >
                  {t("Menu.PromoteVariation")}
                </Menu.Item>

                <Menu.Item
                  leftSection={<IconCopy size="0.875rem" />}
                  onClick={() => store.getState().copyVariationPgn(movePath)}
                >
                  {t("Menu.CopyVariationPGN")}
                </Menu.Item>

                <Menu.Item
                  color="red"
                  leftSection={<IconX size="0.875rem" />}
                  onClick={() => store.getState().deleteMove(movePath)}
                >
                  {t("Menu.DeleteMove")}
                </Menu.Item>
              </Menu.Dropdown>
            </Portal>
          </Menu>
        ) : (
          button
        )}
        {target && !hasMorePriority(movePath, target) && (
          <Tooltip label="Transposition">
            <ActionIcon size="xs" onClick={() => store.getState().goToMove(target)}>
              <IconArrowsJoin size="0.875rem" />
            </ActionIcon>
          </Tooltip>
        )}
      </Box>
      {showComments && !tableLayout && comment && <Comment comment={comment} />}
    </>
  );
}

export default memo(CompleteMoveCell, (prev, next) => {
  return (
    prev.move === next.move &&
    prev.fen === next.fen &&
    prev.comment === next.comment &&
    equal(prev.annotations, next.annotations) &&
    prev.showComments === next.showComments &&
    prev.first === next.first &&
    equal(prev.movePath, next.movePath) &&
    prev.halfMoves === next.halfMoves &&
    prev.tableLayout === next.tableLayout &&
    prev.scoreText === next.scoreText
  );
});
