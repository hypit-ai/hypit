import type { SVGProps } from "react";

export const GITHUB_REPO_URL = "https://github.com/hypit-ai/hypit";
export const DISCORD_URL = "https://discord.gg/DaSMDHM2bS";

type IconProps = SVGProps<SVGSVGElement>;

export function GithubIcon(props: IconProps) {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M12 1.25A10.75 10.75 0 0 0 8.6 22.2c.54.1.73-.23.73-.52v-2.07c-3 .65-3.63-1.27-3.63-1.27-.49-1.25-1.2-1.58-1.2-1.58-.98-.67.08-.66.08-.66 1.08.08 1.65 1.11 1.65 1.11.97 1.65 2.53 1.18 3.15.9.1-.7.38-1.18.68-1.45-2.39-.27-4.9-1.2-4.9-5.31 0-1.18.42-2.14 1.11-2.9-.11-.27-.48-1.37.11-2.86 0 0 .91-.29 2.96 1.11a10.3 10.3 0 0 1 5.39 0c2.05-1.4 2.96-1.11 2.96-1.11.59 1.49.22 2.59.11 2.86.69.76 1.11 1.72 1.11 2.9 0 4.13-2.52 5.03-4.91 5.3.39.34.73.99.73 2v3.02c0 .29.2.63.74.52A10.75 10.75 0 0 0 12 1.25"
        clipRule="evenodd"
      />
    </svg>
  );
}

export function DiscordIcon(props: IconProps) {
  return (
    <svg width={17} height={17} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        fill="currentColor"
        d="M19.35 5.08a17.3 17.3 0 0 0-4.28-1.34l-.52 1.06a15.5 15.5 0 0 0-5.08 0l-.54-1.06a17.2 17.2 0 0 0-4.28 1.35C1.94 9.08 1.2 12.97 1.57 16.8a17.4 17.4 0 0 0 5.25 2.68c.42-.57.8-1.17 1.13-1.8a11 11 0 0 1-1.78-.85l.44-.34a12.5 12.5 0 0 0 10.79 0l.44.34c-.57.33-1.17.61-1.78.85.33.63.7 1.23 1.12 1.8a17.4 17.4 0 0 0 5.26-2.68c.44-4.44-.75-8.3-3.1-11.72zm-10.82 9.6c-1.03 0-1.87-.94-1.87-2.1 0-1.15.82-2.1 1.87-2.1s1.9.95 1.87 2.1c0 1.16-.82 2.1-1.87 2.1m6.99 0c-1.03 0-1.87-.94-1.87-2.1 0-1.15.82-2.1 1.87-2.1s1.89.95 1.87 2.1c0 1.16-.82 2.1-1.87 2.1"
      />
    </svg>
  );
}

export const COMMUNITY_LINKS = [
  { label: "GitHub", href: GITHUB_REPO_URL, Icon: GithubIcon },
  { label: "Discord", href: DISCORD_URL, Icon: DiscordIcon },
] as const;
