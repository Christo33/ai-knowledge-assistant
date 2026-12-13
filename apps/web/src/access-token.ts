const outstanding = new WeakMap<() => Promise<string>, Promise<string>>();
export function sharedAccessToken(get: () => Promise<string>) {
  const pending = outstanding.get(get);
  if (pending) return pending;
  const next = Promise.resolve()
    .then(get)
    .finally(() => outstanding.delete(get));
  outstanding.set(get, next);
  return next;
}
