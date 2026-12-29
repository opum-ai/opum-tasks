/** The order of record ids, wherever a list of them is sorted. Plain text order. */
export function orderIds(left: string, right: string): number {
  return left.localeCompare(right);
}
