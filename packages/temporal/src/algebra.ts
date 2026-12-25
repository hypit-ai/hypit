/** Clock-free temporal algebra shared by domain owners. */
export * from "./domain.js";
export * from "./exact.js";
export * from "./map.js";
export {
  add as addRational,
  ceilRational,
  compare as compareRational,
  decimalToRational,
  divide as divideRational,
  floorDivide as floorDivideRational,
  floorRational,
  modulo as moduloRational,
  multiply as multiplyRational,
  rational,
  rationalToNumber,
  subtract as subtractRational,
} from "./rational.js";
export type { Rational } from "./rational.js";
export type * from "./algebra-types.js";
