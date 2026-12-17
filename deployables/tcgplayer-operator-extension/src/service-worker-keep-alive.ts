// Chrome stops an idle MV3 service worker after 30 seconds; pending fetches and timers
// do not count as activity, but any extension API call resets the idle timer. A paced
// sealed collection can run for minutes, so the poller holds this until it settles.
export const serviceWorkerKeepAliveIntervalMs = 20_000;

export function createServiceWorkerKeepAlive(ping: () => Promise<unknown>) {
  let holders = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return () => {
    holders += 1;
    timer ??= setInterval(() => {
      void Promise.resolve()
        .then(ping)
        .catch(() => undefined);
    }, serviceWorkerKeepAliveIntervalMs);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holders -= 1;
      if (holders === 0) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  };
}
