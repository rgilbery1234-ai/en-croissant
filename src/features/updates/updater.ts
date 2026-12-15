import { getVersion } from "@tauri-apps/api/app";
import { ask } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { atom, getDefaultStore } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { databaseConversionStateAtom, tabsAtom } from "@/state/atoms";
import { flushFileStorageWrites } from "@/state/utils";
import { flushSessionStorage } from "@/state/store/debouncedStorage";
import { allowedUpdate, type Channel } from "./policy";

const buildChannel = import.meta.env.VITE_CHESSORA_UPDATE_CHANNEL;
export const channel: Channel | null =
    buildChannel === "stable" || buildChannel === "test" ? buildChannel : null;
export const updatePreferencesAtom = atomWithStorage(
    "chessora-update-preferences",
    {
        automatic: true,
        notify: true,
        download: false,
        skipped: "",
    },
    undefined,
    { getOnInit: true },
);

type Status =
    | "checking"
    | "latest"
    | "available"
    | "downloading"
    | "ready"
    | "installing"
    | "error";
type State = {
    open: boolean;
    status: Status;
    installed?: string;
    version?: string;
    date?: string;
    notes?: string;
    received?: number;
    total?: number;
    message?: string;
};

export const updateStateAtom = atom<State>({ open: false, status: "checking" });
const store = getDefaultStore();
let active: Update | null = null;
let downloaded = false;
let busy = false;
let startupChecked = false;

const dialogKey = (version: string) => `chessora-update-dialog:${channel}:${version}`;

function patch(state: Partial<State>) {
    store.set(updateStateAtom, (previous) => ({ ...previous, ...state }));
}

async function releaseUpdate() {
    const resource = active;
    active = null;
    downloaded = false;
    await resource?.close().catch(() => {});
}

export function checkOnStartup() {
    if (startupChecked) return;
    startupChecked = true;
    if (store.get(updatePreferencesAtom).automatic) void checkForUpdate(false);
}

export async function checkForUpdate(manual = true) {
    if (!channel) return;
    if (busy) {
        if (manual) patch({ open: true });
        return;
    }
    if (active) {
        if (manual) {
            sessionStorage.setItem(dialogKey(active.version), "shown");
            patch({ open: true });
        }
        return;
    }
    busy = true;
    store.set(updateStateAtom, { open: manual, status: "checking" });
    let autoDownload = false;
    try {
        const installed = await getVersion();
        patch({ installed });
        active = await check({ timeout: 12000 });
        if (!active) {
            patch({ status: "latest", version: installed });
            return;
        }
        const manifest = active.rawJson as {
            platforms?: Record<string, { url?: string; size?: number }>;
        };
        const platform = manifest.platforms?.["windows-x86_64"];
        if (!allowedUpdate(channel, installed, active.version, platform?.url)) {
            throw new Error("The update does not belong to this Chessora channel.");
        }
        const prefs = store.get(updatePreferencesAtom);
        const requested = manual || store.get(updateStateAtom).open;
        if (!requested && `${channel}:${active.version}` === prefs.skipped) {
            await releaseUpdate();
            return;
        }
        if (!requested && !prefs.notify && !prefs.download) {
            await releaseUpdate();
            return;
        }
        const key = dialogKey(active.version);
        const open = requested || (prefs.notify && !sessionStorage.getItem(key));
        if (open) sessionStorage.setItem(key, "shown");
        patch({
            open,
            status: "available",
            version: active.version,
            date: active.date,
            notes: active.body,
            total: platform?.size,
        });
        autoDownload = !requested && prefs.download;
    } catch {
        await releaseUpdate();
        patch({
            status: "error",
            message: "Chessora couldn’t check for updates. Check your connection and try again.",
        });
    } finally {
        busy = false;
    }
    if (autoDownload) await downloadUpdate();
}

export async function downloadUpdate() {
    if (!active || busy || downloaded) return;
    busy = true;
    patch({ status: "downloading", received: 0, message: undefined });
    let received = 0;
    try {
        await active.download(
            (event) => {
                if (event.event === "Started" && event.data.contentLength)
                    patch({ total: event.data.contentLength });
                if (event.event === "Progress") {
                    received += event.data.chunkLength;
                    patch({ received });
                }
            },
            { timeout: 180000 },
        );
        downloaded = true;
        patch({ status: "ready" });
    } catch {
        patch({
            status: "available",
            message:
                "Download or signature verification failed. No update was installed. You can try again.",
        });
    } finally {
        busy = false;
    }
}

function safeToRestart() {
    // Closing all work tabs uses Chessora's normal save prompts and also guards trainers
    // implemented by other features, without coupling the updater to each state machine.
    return (
        store.get(tabsAtom).every((tab) => tab.type === "new") &&
        !store.get(databaseConversionStateAtom).inProgress
    );
}

export async function installUpdate() {
    if (!active || !downloaded || busy) return;
    if (!safeToRestart()) {
        patch({
            message:
                "Finish training and database work, then save and close all board tabs before installing.",
        });
        return;
    }
    busy = true;
    try {
        if (
            !(await ask("Install the verified Chessora update and restart now?", {
                title: "Restart Chessora",
            }))
        )
            return;
        await flushFileStorageWrites();
        if (!safeToRestart()) {
            patch({
                message:
                    "Chessora workspace activity changed. Close all work tabs before installing.",
            });
            return;
        }
        flushSessionStorage();
        patch({ status: "installing", message: undefined });
        await active.install();
    } catch {
        patch({
            status: "ready",
            message:
                "Chessora couldn’t install or restart. Reopen Chessora to check the installed version, or use the release installer.",
        });
    } finally {
        busy = false;
    }
}

export function remindLater() {
    if (store.get(updateStateAtom).status !== "installing") patch({ open: false });
}

export async function skipUpdate() {
    if (busy || !active) return;
    busy = true;
    try {
        const version = `${channel}:${active.version}`;
        store.set(updatePreferencesAtom, (previous) => ({ ...previous, skipped: version }));
        patch({ open: false });
        await releaseUpdate();
    } finally {
        busy = false;
    }
}
