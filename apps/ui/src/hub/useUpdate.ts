/** The update state the banner and Settings share. The Hub owns one instance, so
 *  "Later" lasts as long as the Hub's webview, which hides on close rather than
 *  being destroyed: that is the app session. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkForUpdate,
  downloadUpdate,
  getUpdateState,
  installUpdateAndRestart,
  onUpdate,
  skipUpdate,
  type UpdateState,
} from "../engine/update";

export function useUpdate() {
  const [state, setState] = useState<UpdateState | null>(null);
  const [later, setLater] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const revision = useRef(0);

  const accept = useCallback((s: UpdateState) => {
    revision.current++;
    setState(s);
  }, []);

  const refresh = useCallback(async () => {
    const mine = revision.current;
    const s = await getUpdateState();
    // An event that landed while this was in flight is newer than the reply.
    if (s && mine === revision.current) accept(s);
  }, [accept]);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let live = true;
    let id = 0;
    let delay = 150;
    let stop: (() => void) | undefined;
    // Retried for the reason useSettings retries: the webview can outrun Rust.
    const hydrate = () => void refresh().catch(() => {
      if (!live) return;
      id = window.setTimeout(hydrate, delay);
      delay = Math.min(delay * 2, 2000);
    });
    // Listen first, then ask: the event can fire before the Hub is listening.
    void onUpdate(accept).then((off) => {
      if (!live) return off();
      stop = off;
      hydrate();
    });
    return () => { live = false; clearTimeout(id); stop?.(); };
  }, [accept, refresh]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch (e) {
      setFailure(String(e));
    }
    await refresh().catch(() => {});
    setBusy(false);
  };

  return {
    state,
    later,
    busy,
    checking: checking || state?.phase === "checking",
    error: failure ?? state?.error ?? null,
    refresh,
    check: async () => {
      setChecking(true);
      setFailure(null);
      setLater(null);
      try {
        const s = await checkForUpdate();
        if (s) accept(s);
      } catch (e) {
        setFailure(String(e));
        await refresh().catch(() => {});
      }
      setChecking(false);
    },
    install: () => run(async () => {
      if (state?.phase !== "ready") await downloadUpdate();
      await installUpdateAndRestart();
    }),
    skip: (version: string) => run(() => skipUpdate(version)),
    postpone: () => setLater(state?.version ?? null),
  };
}

export type Update = ReturnType<typeof useUpdate>;
