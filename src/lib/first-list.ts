// A window has six connections to its PC. What nobody looks at yet asks once the first chat list is in,
// so the list, the live stream and the open chat always find one free.
let list: Promise<unknown> | undefined;

export function firstListAsked<T>(answer: Promise<T>): Promise<T> {
  const asked = answer.catch(() => {}).then(() => {
    if (list === asked) list = undefined;
  });
  list = asked;
  return answer;
}

export const afterFirstList = <T>(ask: () => Promise<T>): Promise<T> => list ? list.then(ask) : ask();
