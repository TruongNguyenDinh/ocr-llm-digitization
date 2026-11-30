// One "word" character: a letter, an accent mark, a digit or "_".
const word = /[\p{L}\p{M}\p{N}_]/u

/**
 * Grow a changed range to whole words, so the log shows "chính" instead of
 * just the changed letter. The same growth is applied to `before` and `after`.
 */
export function wordChange(before: string, after: string, start: number, end: number, afterStart: number, afterEnd: number) {
  let left = start
  let right = end
  let nextLeft = afterStart
  let nextRight = afterEnd

  // Move left while both texts have a word character there.
  while (left > 0 && nextLeft > 0 && word.test(before[left - 1]) && word.test(after[nextLeft - 1])) {
    left--
    nextLeft--
  }
  // Move right while both texts have a word character there.
  while (right < before.length && nextRight < after.length && word.test(before[right]) && word.test(after[nextRight])) {
    right++
    nextRight++
  }

  return {
    start: left,
    end: right,
    afterStart: nextLeft,
    afterEnd: nextRight,
    before: before.slice(left, right),
    after: after.slice(nextLeft, nextRight),
  }
}
