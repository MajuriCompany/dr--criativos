"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TrackedAd } from "./jobs";

const ACTIVE_POLL_MS = 4000;
const IDLE_POLL_MS = 30000;

export interface UseTrackedAdsResult {
  ads: TrackedAd[];
  refresh: () => void;
}

// One request covers every ad, instead of one poll per job: the worker
// already uses most of Upstash's free-tier command budget (see config.py).
// Slows down when nothing is running and pauses while the tab is hidden.
export function useTrackedAds(): UseTrackedAdsResult {
  const [ads, setAds] = useState<TrackedAd[]>([]);
  const tickRef = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function tick() {
      clearTimeout(timer);
      let delay = IDLE_POLL_MS;
      if (!document.hidden) {
        try {
          const res = await fetch("/api/jobs/batch");
          if (res.ok) {
            const data: TrackedAd[] = await res.json();
            if (stopped) return;
            setAds(data);
            if (data.some((ad) => ad.status === "pending" || ad.status === "running")) {
              delay = ACTIVE_POLL_MS;
            }
          }
        } catch {
          // Network blip: the next tick tries again.
        }
      }
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
    }

    tickRef.current = tick;
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  const refresh = useCallback(() => tickRef.current(), []);
  return { ads, refresh };
}
