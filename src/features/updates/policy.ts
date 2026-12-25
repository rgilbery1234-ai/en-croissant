export const channels = {
    stable: {
        manifest:
            "https://github.com/rgilbery1234-ai/en-croissant/releases/download/chessora-stable/latest.json",
        assets: "https://github.com/rgilbery1234-ai/en-croissant/releases/download/chessora-v",
    },
    test: {
        manifest: "http://127.0.0.1:41777/latest.json",
        assets: "http://127.0.0.1:41777/",
    },
} as const;

export type Channel = keyof typeof channels;

export function allowedUpdate(channel: Channel, current: string, version: string, url: unknown) {
    const semantic = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
    if (!semantic.test(current) || !semantic.test(version)) return false;
    const installed = current.split(".").map(Number);
    const available = version.split(".").map(Number);
    const firstDifference = available.findIndex((part, index) => part !== installed[index]);
    if (firstDifference === -1 || available[firstDifference] <= installed[firstDifference])
        return false;
    const prefix =
        channel === "stable" ? `${channels.stable.assets}${version}/` : channels.test.assets;
    return url === `${prefix}Chessora_${version}_x64-setup.exe`;
}
