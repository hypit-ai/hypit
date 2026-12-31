import type { PackTextNotice } from "@hypit/application";

const maxNoticeLength = 300;

/** A long line is cut around the part that matters, so that the part itself is never hidden. */
function excerpt(line: string, index: number): string {
  const text = line.trim();
  const at = Math.max(0, index - (line.length - line.trimStart().length));
  if (text.length <= maxNoticeLength) return text;
  const start = Math.min(Math.max(0, at - 80), text.length - maxNoticeLength + 2);
  return `${start === 0 ? "" : "…"}${text.slice(start, start + maxNoticeLength - 2)}${start + maxNoticeLength - 2 >= text.length ? "" : "…"}`;
}

const secretPatterns: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: "a Google API key", pattern: /\bAIza[0-9A-Za-z\-_]{35}\b/gu },
  { name: "a private key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/gu },
  { name: "a GitHub token", pattern: /\b(?:gh[pousr]_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{20,})\b/gu },
  { name: "an AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/gu },
  { name: "an OAuth access token", pattern: /\bya29\.[0-9A-Za-z\-_]{40,}\b/gu },
  { name: "an API key", pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/gu },
];

/** Where the folders of the users are: on macOS and Linux, on a drive in Git Bash, WSL and Cygwin, on a volume, and on Windows. */
const homeFolders = [
  String.raw`(?<![\p{L}\p{N}._~-])(?:/Users/|/home/|/var/home/|(?:/mnt|/cygdrive)?/[A-Za-z]/Users/|(?:/System)?/Volumes/[^/\r\n]+/Users/)`,
  String.raw`\b[A-Za-z]:(?:\\{1,2}|/)Users(?:\\{1,2}|/)`,
];
const personalPath = new RegExp(String.raw`(?:${homeFolders.join("|")})(?!Shared\b)[A-Za-z0-9._-]+(?:\\|/)`, "gu");

function lineCounter(text: string): (index: number) => number {
  let at = 0;
  let line = 1;
  return index => {
    for (; at < index; at += 1) if (text.charCodeAt(at) === 10) line += 1;
    return line;
  };
}

/** Credentials and paths of a personal computer in a text. The message never repeats a credential. */
export function findPrivateText(text: string): readonly { readonly line: number; readonly message: string; readonly personalPath?: boolean }[] {
  const found: { line: number; message: string; personalPath?: boolean }[] = [];
  for (const { name, pattern } of secretPatterns) {
    const lineOf = lineCounter(text);
    for (const match of text.matchAll(pattern)) {
      found.push({ line: lineOf(match.index), message: `This looks like ${name}. Remove it, and revoke it if it is real.` });
    }
  }
  const lineOf = lineCounter(text);
  for (const match of text.matchAll(personalPath)) {
    found.push({ line: lineOf(match.index), personalPath: true, message: "A local home path may disclose a username. Review it before publishing." });
  }
  return found.sort((a, b) => a.line - b.line);
}

const commands = [
  "apt", "apt-get", "bash", "brew", "bun", "bunx", "chmod", "chown", "conda", "corepack", "curl", "deno", "dnf", "docker", "ffmpeg",
  "ffprobe", "gh", "git", "hypit", "hypit-mcp", "iex", "invoke-webrequest", "irm", "iwr", "mkdir", "nc", "node", "npm", "npx", "osascript",
  "pip", "pip3", "pipx", "pnpm", "powershell", "pwsh", "python", "python3", "rm", "rsync", "scp", "sh", "ssh", "sudo", "tsx", "unzip", "uv",
  "uvx", "wget", "yarn", "zsh",
];
/** Commands that are also English words, so they count only where a command is meant. */
const wordCommands = ["cargo", "cmd", "cp", "eval", "export", "gem", "go", "kill", "make", "mv", "open", "ruby", "source", "tar"];
const command = (names: readonly string[]) => `(?:${names.join("|")})(?:\\.exe)?\\s+[^\\s\`]`;
const commandLine = new RegExp(
  `^\\s*(?:[-*+]\\s+|\\d+[.)]\\s+|>\\s*)*${command(commands)}|(?:^\\s*[$%]\\s+|\`\\s*(?:[$%]\\s+)?|&&\\s*|\\|\\s*)${command([...commands, ...wordCommands])}`,
  "iu",
);
const address = /\b(?:https?|ftp|file|ssh|wss?):\/\//iu;
const shellFence = /^\s*(?:`{3,}|~{3,})\s*(?:sh|bash|zsh|shell|shellscript|console|terminal|powershell|pwsh|ps1|cmd|bat|batch)\b/iu;
const anyFence = /^\s*(?:`{3,}|~{3,})/u;

/** Lines of instructions for an Agent that run a command or open an address. A person has to read them. */
export function findInstructionNotices(file: string, text: string): readonly PackTextNotice[] {
  const notices: PackTextNotice[] = [];
  let fence: "shell" | "other" | undefined;
  for (const [index, line] of text.split(/\r\n|\r|\n/u).entries()) {
    if (anyFence.test(line)) {
      fence = fence !== undefined ? undefined : shellFence.test(line) ? "shell" : "other";
      continue;
    }
    if (line.trim() === "") continue;
    const at = fence === "shell" && !line.trimStart().startsWith("#")
      ? 0
      : [commandLine.exec(line)?.index, address.exec(line)?.index].find(found => found !== undefined);
    if (at !== undefined) notices.push({ file, line: index + 1, text: excerpt(line.replace(personalPath, "[local path]/"), at) });
  }
  return notices;
}

/** Text of a file, or undefined when the bytes are not text. */
export function decodePackText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** What may stand before the first element of an XML file, each with its end. A document type can hold declarations in brackets. */
const xmlPreludes: readonly { readonly start: RegExp; readonly end: RegExp }[] = [
  { start: /^<\?/u, end: /\?>/u },
  { start: /^<!--/u, end: /-->/u },
  { start: /^<!doctype\b[^>[]*\[/iu, end: /\]\s*>/u },
  { start: /^<!doctype\b/iu, end: />/u },
];

/** Whether a text is an SVG image. */
export function isSvgText(text: string): boolean {
  let rest = text.trimStart();
  for (;;) {
    if (/^<svg[\s>/]/iu.test(rest)) return true;
    const end = xmlPreludes.find(prelude => prelude.start.test(rest))?.end.exec(rest);
    if (end == null) return false;
    rest = rest.slice(end.index + end[0].length).trimStart();
  }
}
