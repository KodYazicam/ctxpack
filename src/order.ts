/**
 * Locale-independent string order: UTF-16 code units. `localeCompare` depends
 * on the runtime locale and ICU build, so the same repository could be packed
 * in a different order (and therefore different token budget) on two machines.
 */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
