const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Matches the given component names where they stand alone, so that `local/title` is not found in `local/title-card`. */
function mentionPattern(names: Iterable<string>): RegExp | undefined {
  const ordered = [...names].sort((a, b) => b.length - a.length).map(escapeRegExp);
  return ordered.length === 0
    ? undefined
    : new RegExp(`(?<![A-Za-z0-9_@./-])(?:${ordered.join("|")})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "gu");
}

/** The component names that occur in a text. */
export function findMentions(text: string, names: Iterable<string>): ReadonlySet<string> {
  const pattern = mentionPattern(names);
  return new Set(pattern === undefined ? [] : [...text.matchAll(pattern)].map(([name]) => name));
}

/** Replaces all names at the same time, so that two components can also exchange their names. */
export function replaceMentions(text: string, names: ReadonlyMap<string, string>): string {
  const pattern = mentionPattern(names.keys());
  return pattern === undefined ? text : text.replace(pattern, name => names.get(name)!);
}

/** The roots and every component that they use, directly or through others. */
export function followComponents(roots: Iterable<string>, usesOf: (name: string) => Iterable<string>): ReadonlySet<string> {
  const found = new Set<string>();
  const waiting = [...roots];
  for (let name = waiting.pop(); name !== undefined; name = waiting.pop()) {
    if (found.has(name)) continue;
    found.add(name);
    waiting.push(...usesOf(name));
  }
  return found;
}
