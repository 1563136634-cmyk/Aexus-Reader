import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useAexusStore } from "../store/useAexusStore";

export interface ConfirmOptions {
  title: string;
  message: string;
  okLabel: string;
  cancelLabel: string;
  kind?: "warning" | "info" | "error";
}

/** Confirm a destructive or discard action safely across desktop, headless, and browser hosts. */
export async function confirmAction({ title, message, okLabel, cancelLabel, kind = "warning" }: ConfirmOptions): Promise<boolean> {
  if (isTauri() && !useAexusStore.getState().headlessHost) {
    try {
      return await confirmDialog(message, { title, kind, okLabel, cancelLabel });
    } catch {
      // Fall back to window.confirm if the dialog plugin is unavailable.
    }
  }
  return window.confirm(message);
}
