export const softEase = [.4, 0, .2, 1] as const;

export function enterMotion(reduced?: boolean | null) {
  return {
    initial: { opacity: 0, y: reduced ? 0 : 4 },
    animate: { opacity: 1, y: 0 },
    exit: { opacity: 0, y: 0 },
    transition: { duration: reduced ? 0 : .2, ease: softEase },
  };
}
