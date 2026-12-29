/**
 * A family, a hyphen and a whole number, such as `OTSK-12`: the form the
 * commands accept as an id. `T-007`, `T-0` and `É-1` don't have it.
 */
const ID_FORM = /^([A-Za-z][A-Za-z0-9]*)-([1-9][0-9]*)$/;

function idParts(
  text: string,
): { readonly family: string; readonly digits: string } | undefined {
  const [, family, digits] = ID_FORM.exec(text) ?? [];
  if (family === undefined || digits === undefined) return undefined;
  return { family: family.toLowerCase(), digits };
}

/** By character code, so the language of the computer plays no part. */
function byText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * ODOC-764: the one order of ids, for every list of them that is shown or
 * stored. The family comes first, as text without regard to case, then the
 * number by its value, then the exact text. Text that isn't an id comes after
 * all ids.
 *
 * Only identical texts compare as 0, so the order in which records were read
 * never shows, and swapping the arguments gives the exact reverse.
 */
export function orderIds(left: string, right: string): number {
  const a = idParts(left);
  const b = idParts(right);
  if (a === undefined || b === undefined) {
    if (a !== undefined) return -1;
    if (b !== undefined) return 1;
    return byText(left, right);
  }
  return (
    byText(a.family, b.family) ||
    // An id's number has no leading zeros, so the longer one is the larger,
    // and numbers of one length order as text. No number is too long for that.
    a.digits.length - b.digits.length ||
    byText(a.digits, b.digits) ||
    byText(left, right)
  );
}
