/** Clock-free temporal algebra shared by domain owners. */
export * from "./domain.js";
export * from "./exact.js";
export * from "./map.js";
export { add as addRational, compare as compareRational, divide as divideRational,
  multiply as multiplyRational, rational, subtract as subtractRational } from "./rational.js";
export type { Rational } from "./rational.js";
export type * from "./algebra-types.js";
