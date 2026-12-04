import { Button, NumberInput, Stack, Switch } from "@mantine/core";
import { useAtom } from "jotai";
import { defaultPieceAnimation, pieceAnimationAtom } from "@/state/atoms";

export default function PieceAnimationSetting() {
  const [animation, setAnimation] = useAtom(pieceAnimationAtom);
  return (
    <Stack gap="xs">
      <Switch
        label="Enable animations"
        checked={animation.enabled}
        onChange={(event) => setAnimation({ ...animation, enabled: event.currentTarget.checked })}
      />
      <NumberInput
        label="Duration (ms)"
        value={animation.duration}
        min={50}
        max={350}
        step={10}
        allowDecimal={false}
        disabled={!animation.enabled}
        onChange={(duration) => {
          if (typeof duration === "number" && duration >= 50 && duration <= 350) {
            setAnimation({ ...animation, duration });
          }
        }}
      />
      <Button
        size="compact-xs"
        variant="subtle"
        onClick={() => setAnimation(defaultPieceAnimation)}
      >
        Reset animation settings
      </Button>
    </Stack>
  );
}
