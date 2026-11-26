// Board filters that survive a reload: whose tasks, search text, tag.
import { useSyncExternalStore } from "react";

export interface ViewState {
  scope: "mine" | "all";
  query: string;
  tag: string | null;
}

const KEY = "agent-backlog:view";
const DEFAULT: ViewState = { scope: "mine", query: "", tag: null };

function read(): ViewState {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === null) return DEFAULT;
    const v = JSON.parse(raw) as Partial<ViewState>;
    return {
      scope: v.scope === "all" ? "all" : "mine",
      query: "",
      tag: typeof v.tag === "string" ? v.tag : null,
    };
  } catch {
    return DEFAULT;
  }
}

let state: ViewState | null = null;
const listeners = new Set<() => void>();

function current(): ViewState {
  state ??= read();
  return state;
}

export function setView(patch: Partial<ViewState>) {
  state = { ...current(), ...patch };
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ scope: state.scope, tag: state.tag }));
  } catch {
    // storage blocked: filters last for this session
  }
  for (const l of listeners) l();
}

export function useView(): ViewState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    current,
    current,
  );
}

/** The task id in the panel route (`/plugins/agent-backlog/board/42`), or null. */
export function taskIdFromSubPath(subPath: string): number | null {
  const first = subPath.split("/")[0] ?? "";
  let decoded = first;
  try {
    decoded = decodeURIComponent(first);
  } catch {
    return null;
  }
  if (!/^\d+$/.test(decoded)) return null;
  const id = Number(decoded);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
