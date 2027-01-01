export function addCookieMarkers(forbidden, cookies) {
  for (const cookie of cookies) if (cookie.value) forbidden.add(cookie.value);
}

export function watchSessionMarkers(context, forbidden) {
  const cookieReads = new Set();
  let cookieReadFailed = false;
  context.on("response", () => {
    const read = Promise.resolve()
      .then(() => context.cookies())
      .then((cookies) => addCookieMarkers(forbidden, cookies));
    cookieReads.add(read);
    void read
      .catch(() => {
        cookieReadFailed = true;
      })
      .finally(() => cookieReads.delete(read));
  });
  return { cookieReads, hasFailure: () => cookieReadFailed };
}
