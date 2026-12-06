import { expect, test } from "vitest";
import { allowedUpdate, channels } from "./policy";

const stable = `${channels.stable.assets}0.15.3/Chessora_0.15.3_x64-setup.exe`;
const testAsset = `${channels.test.assets}Chessora_0.15.3_x64-setup.exe`;

test("Stable accepts only the correct x64 Chessora release asset and a newer version", () => {
    expect(allowedUpdate("stable", "0.15.2", "0.15.3", stable)).toBe(true);
    expect(allowedUpdate("stable", "0.15.3", "0.15.3", stable)).toBe(false);
    expect(allowedUpdate("stable", "0.16.0", "0.15.3", stable)).toBe(false);
    expect(allowedUpdate("stable", "0.15.2", "0.15.3", stable.replace("chessora-v", "v"))).toBe(
        false,
    );
    expect(
        allowedUpdate(
            "stable",
            "0.15.2",
            "0.15.3",
            stable.replace("rgilbery1234-ai", "franciscoBSalgueiro"),
        ),
    ).toBe(false);
    expect(allowedUpdate("stable", "0.15.2", "0.15.3", stable.replace("x64", "arm64"))).toBe(false);
});

test("Stable and isolated test assets cannot cross channels", () => {
    expect(allowedUpdate("test", "0.15.2", "0.15.3", testAsset)).toBe(true);
    expect(allowedUpdate("test", "0.15.2", "0.15.3", stable)).toBe(false);
    expect(allowedUpdate("stable", "0.15.2", "0.15.3", testAsset)).toBe(false);
    expect(allowedUpdate("stable", "0.15.2", "0.15.3-beta.1", stable)).toBe(false);
    expect(allowedUpdate("test", "0.15.2", "0.15.3", undefined)).toBe(false);
});
