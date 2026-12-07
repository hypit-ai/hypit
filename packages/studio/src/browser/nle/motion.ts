import { softEase } from "../shared/motion.js";
export { enterMotion, softEase } from "../shared/motion.js";

export function fadeMotion(reduced?: boolean | null) {
  return {
    initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 },
    transition: { duration: reduced ? 0 : .15, ease: softEase },
  };
}

export function expandMotion(reduced?: boolean | null) {
  return {
    initial: { opacity: 0, height: 0 }, animate: { opacity: 1, height: "auto" }, exit: { opacity: 0, height: 0 },
    transition: { duration: reduced ? 0 : .2, ease: softEase },
  };
}
