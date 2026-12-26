/** CC-C3: only check a cursor when another page is needed. Never echo the token. */
export function cursorProblem(cursor: string, sent: ReadonlySet<string>) {
  if (cursor === '') return 'no usable pagination cursor';
  if (sent.has(cursor)) return 'the same pagination cursor twice';
  return undefined;
}

export type CursorProblem = ReturnType<typeof cursorProblem>;
