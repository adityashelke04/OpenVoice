/** Over-the-air updates: the commands `ov_app::update` answers and the events it
 *  emits. Every event carries the whole state, so no listener has to merge. */

import { call } from "./settings";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  /** The offered version. */
  version: string | null;
  notes: string | null;
  /** Unix ms of the last completed check. */
  lastChecked: number | null;
  downloaded: number;
  total: number | null;
  /** Install requested, queued until dictation is idle. */
  waiting: boolean;
  /** The offered version is the one the user skipped. */
  skipped: boolean;
  /** Set only for actions the user started. */
  error: string | null;
}

export type Offer = UpdateState & { version: string };

/** The state, when it has a newer version to talk about. */
export function offer(s: UpdateState | null): Offer | null {
  return s?.version && s.phase !== "idle" && s.phase !== "upToDate" ? (s as Offer) : null;
}

export const getUpdateState = () => call<UpdateState>("get_update_state");
export const checkForUpdate = () => call<UpdateState>("check_for_update");
/** Downloads and verifies the signature; nothing is applied. */
export const downloadUpdate = () => call<void>("download_update");
/** Queued on the Rust side while a dictation is in progress. */
export const installUpdateAndRestart = () => call<void>("install_update_and_restart");
export const skipUpdate = (version: string) => call<void>("skip_update", { version });

const EVENTS = ["update://available", "update://progress", "update://ready", "update://error"];

/** Subscribe to every update event. Resolves to the unsubscribe function. */
export async function onUpdate(fn: (state: UpdateState) => void): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  const stops = await Promise.all(EVENTS.map((name) => listen<UpdateState>(name, (e) => fn(e.payload))));
  return () => stops.forEach((stop) => stop());
}
