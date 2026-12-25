import { Text } from "@mantine/core";
import { memo } from "react";
import { openings } from "@/features/repertoireExplorer/openings";
import type { TreeNode } from "@/utils/treeReducer";
import classes from "./LinePanels.module.css";
import { playedOpening } from "./presentation";

export default memo(function LineOpening({
  positions,
  ply,
}: {
  positions: readonly TreeNode[];
  ply: number;
}) {
  const opening = playedOpening(positions, ply, openings);
  const [family, ...parts] = opening?.name.split(/:\s*/) ?? [];
  const variation = parts.join(": ");
  const namedVariation = variation && !/^(normal|main) variation$/i.test(variation);
  return (
    <div className={classes.opening} data-line-opening>
      <Text fw={600} size="sm" truncate title={family}>
        {family ?? "Line practice"}
      </Text>
      {namedVariation && (
        <Text c="dimmed" size="xs" truncate title={variation}>
          {variation}
        </Text>
      )}
    </div>
  );
});
