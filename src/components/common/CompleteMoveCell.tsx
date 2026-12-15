import { ActionIcon, Box, Menu, Portal, Text, Tooltip } from "@mantine/core";
import {
  IconArrowsJoin,
  IconCheck,
  IconChevronsUp,
  IconChevronUp,
  IconCopy,
  IconFlag,
  IconX,
} from "@tabler/icons-react";
import equal from "fast-deep-equal";
import { useAtomValue, useSetAtom } from "jotai";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import Comment from "@/components/common/Comment";
import {
  currentPracticeTabAtom,
  currentTabAtom,
  currentTabSelectedAtom,
  moveTrainingPromptAtom,
  moveTrainingRequestAtom,
  practiceStateAtom,
} from "@/state/atoms";
import type { Annotation } from "@/utils/annotation";
import { hasMorePriority, stripClock } from "@/utils/chess";
import {
  isRepertoireTurn,
  primaryMoveIndex,
  repertoireMoveRole,
  savedMoveAtPath,
} from "@/utils/repertoireMoveRoles";
import { getTabFile, getTabGameNumber } from "@/utils/tabs";
import MoveCell from "./MoveCell";
import type { createNotationSelection } from "./notationStore";
import { TreeStateContext } from "./TreeStateContext";

export const NotationContext = createContext<{
  subscribeToMove: ReturnType<typeof createNotationSelection>;
  transpositions: Map<string, number[]> | null;
} | null>(null);

function RepertoireMoveMenu({ path, file, game }: { path: number[]; file: string; game: number }) {
  const { t } = useTranslation();
  const store = useContext(TreeStateContext)!;
  const setRequest = useSetAtom(moveTrainingRequestAtom);
  const setPanel = useSetAtom(currentTabSelectedAtom);
  const setPracticeTab = useSetAtom(currentPracticeTabAtom);
  const prompt = useAtomValue(moveTrainingPromptAtom);
  const classicReview = useAtomValue(practiceStateAtom);
  const { root, headers, setRepertoireMoveRole } = store.getState();
  const saved = savedMoveAtPath(root, path);
  if (!saved || !isRepertoireTurn(saved.parent, headers.orientation || "white")) return null;
  const current = repertoireMoveRole(saved.node, saved.index, primaryMoveIndex(saved.parent));
  const roles = [
    ["primary", t("Board.Practice.PrimaryMove", "Primary repertoire move")],
    ["alternative", t("Board.Practice.AlternativeMove", "Trainable alternative")],
    ["study", t("Board.Practice.StudyMove", "Study-only variation")],
  ] as const;
  return (
    <>
      <Menu.Divider />
      <Menu.Label>{t("Board.Practice.MoveStatus", "Repertoire move status")}</Menu.Label>
      {roles.map(([role, label]) => (
        <Menu.Item
          key={role}
          renderRoot={(props) => <button {...props} role="menuitemradio" />}
          aria-checked={current === role}
          rightSection={current === role && <IconCheck size="0.875rem" aria-hidden />}
          onClick={() => setRepertoireMoveRole(path, role)}
        >
          {label}
        </Menu.Item>
      ))}
      {current === "alternative" && (
        <Menu.Item
          disabled={!!prompt || classicReview.phase !== "idle"}
          onClick={() => {
            setRequest({ path, file, game });
            setPracticeTab("train");
            setPanel("practice");
          }}
        >
          {t("Board.Practice.PractiseAlternative", "Practise this alternative")}
        </Menu.Item>
      )}
    </>
  );
}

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
  const keyboardMenuTarget = useRef<HTMLElement | null>(null);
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
      onKeyDown={(event) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          event.stopPropagation();
          keyboardMenuTarget.current = event.currentTarget.parentElement;
          setOpen(true);
        }
      }}
      menuOpen={open}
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
          <Menu
            opened={open}
            onChange={(opened) => {
              const target = keyboardMenuTarget.current;
              if (!opened && target) {
                keyboardMenuTarget.current = null;
                requestAnimationFrame(() => target.querySelector("button")?.focus());
              }
              setOpen(opened);
            }}
            width={230}
          >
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
                {tabFile?.metadata.type === "repertoire" && (
                  <RepertoireMoveMenu
                    path={movePath}
                    file={tabFile.path}
                    game={getTabGameNumber(currentTab)}
                  />
                )}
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
