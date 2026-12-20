export {
  fetchTcgplayerSetNames,
  createTcgplayerSealedFetch,
} from "../../tcgplayer-operator-extension/src/tcgplayer-set-name-endpoint";

export function createPlatformKeepAlive(ping: () => Promise<unknown>) {
  let holders = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return () => {
    holders += 1;
    timer ??= setInterval(
      () =>
        void Promise.resolve()
          .then(ping)
          .catch(() => undefined),
      20_000,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--holders === 0) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  };
}
