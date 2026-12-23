/** Orders strings by code unit, the same on every machine. `localeCompare` depends on the system locale. */
export const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);
