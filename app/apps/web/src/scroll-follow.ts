export function nextStickBottom(distance: number, lineHeight: number, current: boolean): boolean {
  if (distance <= lineHeight) return true;
  if (distance > lineHeight * 3) return false;
  return current;
}
