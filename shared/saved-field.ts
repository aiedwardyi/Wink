/** A receipt belongs to the edit it left with, including when the editor was reopened. */
export function saveField<T>(read: () => T, sent = read()) {
  const current = () => Object.is(read(), sent);
  return {
    current,
    settle(apply: () => void): boolean {
      if (!current()) return false;
      apply();
      return true;
    },
  };
}
