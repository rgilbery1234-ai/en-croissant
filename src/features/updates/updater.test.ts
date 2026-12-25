import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getDefaultStore } from "jotai";

const mock = vi.hoisted(() => ({
    check: vi.fn(),
    version: vi.fn(),
    ask: vi.fn(),
    flush: vi.fn(),
    flushFiles: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mock.check }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mock.version }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: mock.ask }));
vi.mock("@/state/store/debouncedStorage", () => ({ flushSessionStorage: mock.flush }));
vi.mock("@/state/utils", () => ({ flushFileStorageWrites: mock.flushFiles }));
vi.mock("@/state/atoms", async () => {
    const { atom } = await import("jotai");
    return {
        tabsAtom: atom<{ type: string }[]>([]),
        databaseConversionStateAtom: atom({ inProgress: false }),
    };
});

function candidate() {
    return {
        version: "0.15.3",
        date: "2026-11-30T10:00:00Z",
        body: "Repertoire improvements",
        rawJson: {
            platforms: {
                "windows-x86_64": {
                    url: "http://127.0.0.1:41777/Chessora_0.15.3_x64-setup.exe",
                    size: 200,
                },
            },
        },
        close: vi.fn().mockResolvedValue(undefined),
        download: vi.fn().mockResolvedValue(undefined),
        install: vi.fn().mockResolvedValue(undefined),
    };
}

beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubEnv("VITE_CHESSORA_UPDATE_CHANNEL", "test");
    localStorage.clear();
    sessionStorage.clear();
    mock.version.mockResolvedValue("0.15.2");
});

afterEach(() => vi.unstubAllEnvs());

test("the automatic dialog opens once per session and manual checks can reopen it", async () => {
    const update = candidate();
    mock.check.mockResolvedValue(update);
    const api = await import("./updater");
    await api.checkForUpdate(false);
    expect(getDefaultStore().get(api.updateStateAtom)).toMatchObject({
        open: true,
        status: "available",
        notes: update.body,
    });
    api.remindLater();

    vi.resetModules();
    const reloaded = await import("./updater");
    await reloaded.checkForUpdate(false);
    expect(getDefaultStore().get(reloaded.updateStateAtom)).toMatchObject({
        open: false,
        status: "available",
    });
    await reloaded.checkForUpdate();
    expect(getDefaultStore().get(reloaded.updateStateAtom)).toMatchObject({
        open: true,
        notes: update.body,
    });
    expect(mock.check).toHaveBeenCalledTimes(2);
});

test("an offline startup stays quiet and a manual check can recover", async () => {
    const api = await import("./updater");
    mock.check.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(null);
    await api.checkForUpdate(false);
    expect(getDefaultStore().get(api.updateStateAtom)).toMatchObject({
        status: "error",
        open: false,
    });
    await api.checkForUpdate(true);
    expect(getDefaultStore().get(api.updateStateAtom)).toMatchObject({
        status: "latest",
        open: true,
        installed: "0.15.2",
    });
});

test("manual check joins a pending startup check without sending a second request", async () => {
    const api = await import("./updater");
    const start = api.checkForUpdate(false);
    mock.check.mockResolvedValue(candidate());
    await api.checkForUpdate();
    await start;
    expect(mock.check).toHaveBeenCalledTimes(1);
    expect(getDefaultStore().get(api.updateStateAtom)).toMatchObject({
        open: true,
        version: "0.15.3",
        status: "available",
        notes: "Repertoire improvements",
    });
});

test("a failed download never becomes installable and can be retried with progress", async () => {
    const api = await import("./updater");
    const update = candidate();
    update.download
        .mockRejectedValueOnce(new Error("invalid signature"))
        .mockImplementationOnce(async (progress) => {
            progress({ event: "Started", data: { contentLength: 250 } });
            progress({ event: "Progress", data: { chunkLength: 110 } });
        });
    mock.check.mockResolvedValue(update);
    await api.checkForUpdate();
    await api.downloadUpdate();
    await api.installUpdate();
    expect(update.install).not.toHaveBeenCalled();
    await api.downloadUpdate();
    expect(getDefaultStore().get(api.updateStateAtom)).toMatchObject({
        status: "ready",
        total: 250,
        received: 110,
    });
});

test("installation requires a closed workspace and approval, and flushes before invoking native install", async () => {
    const api = await import("./updater");
    const { tabsAtom } = await import("@/state/atoms");
    const update = candidate();
    mock.check.mockResolvedValue(update);
    await api.checkForUpdate();
    await api.downloadUpdate();
    const store = getDefaultStore();
    store.set(tabsAtom, [{ type: "analysis" } as never]);
    await api.installUpdate();
    expect(mock.ask).not.toHaveBeenCalled();
    expect(update.install).not.toHaveBeenCalled();
    store.set(tabsAtom, []);
    mock.ask.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await api.installUpdate();
    expect(update.install).not.toHaveBeenCalled();
    await api.installUpdate();
    expect(mock.flushFiles).toHaveBeenCalledOnce();
    expect(mock.flush).toHaveBeenCalledBefore(update.install);
    expect(update.install).toHaveBeenCalledOnce();
});
