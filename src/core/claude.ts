import { existsSync, readFileSync } from "fs";
import { basename } from "path";
import yaml from "js-yaml";
import { type DevhqConfig, type ServiceConfig } from "./config";

/**
 * Minimal shape for generating CLAUDE.md from raw devhq.yaml
 * (before full config validation in `devhq init`).
 */
interface RawConfig {
  project: {
    name: string;
    workspaces_dir: string;
    base_branch?: string;
  };
  services: Record<string, {
    path: string;
    port: number;
    depends_on?: string[];
  }>;
}

/**
 * Generate a repo-level CLAUDE.md from devhq.yaml (Layer 1).
 * Called during `devhq init`. This file lives in the repo root and travels
 * with every worktree, giving Claude Code immediate codebase context.
 */
export function generateRepoClaude(repoRoot: string, wsYamlPath: string): string {
  // If devhq.yaml exists and is parseable, generate from it
  if (existsSync(wsYamlPath)) {
    try {
      const raw = yaml.load(readFileSync(wsYamlPath, "utf8")) as RawConfig;
      if (raw?.project?.name && raw?.services) {
        return buildRepoClaude(raw);
      }
    } catch {
      // Fall through to generic template
    }
  }

  // Generic template if devhq.yaml isn't ready yet
  const name = basename(repoRoot);
  return `# ${name}

## Architecture

<!-- Describe your project structure here -->

## Services

<!-- This project uses \`devhq\` for workspace management. Run \`devhq svc ps\` to see service status. -->

## Development

\`\`\`bash
devhq workspace create <branch>   # create a workspace
devhq workspace cd <branch>       # switch to it
devhq svc start            # start all services
devhq svc ps               # check status
devhq svc stop             # stop all services
\`\`\`

## Conventions

<!-- Add coding conventions, patterns, and important context here -->
`;
}

function buildRepoClaude(config: RawConfig): string {
  const { project, services } = config;
  const serviceNames = Object.keys(services);

  let md = `# ${project.name}\n\n`;

  // Architecture section
  md += `## Architecture\n\n`;
  md += `| Service | Path | Port |\n`;
  md += `|---------|------|------|\n`;
  for (const [name, svc] of Object.entries(services)) {
    md += `| ${name} | \`${svc.path}\` | ${svc.port} |\n`;
  }
  md += `\n`;

  // Dependencies
  const deps = Object.entries(services).filter(([_, svc]) => svc.depends_on?.length);
  if (deps.length > 0) {
    md += `### Service Dependencies\n\n`;
    for (const [name, svc] of deps) {
      md += `- **${name}** depends on: ${svc.depends_on!.join(", ")}\n`;
    }
    md += `\n`;
  }

  // Development section
  md += `## Development\n\n`;
  md += `This project uses [\`devhq\`](https://github.com/AntSan813/devhq) for workspace management. `;
  md += `Each workspace is an isolated git worktree.\n\n`;
  md += `\`\`\`bash\n`;
  md += `devhq workspace create <branch>   # create a workspace\n`;
  md += `devhq workspace cd <branch>       # switch to it\n`;
  md += `devhq svc start            # start all services\n`;
  md += `devhq svc ps               # check status\n`;
  md += `devhq svc logs <service>   # view logs\n`;
  md += `devhq svc stop             # stop all services\n`;
  md += `\`\`\`\n\n`;

  md += `Each service uses the port declared in \`devhq.yaml\`. Run services in one workspace at a time, or stop the holding workspace before starting another.\n\n`;

  // Conventions placeholder
  md += `## Conventions\n\n`;
  md += `<!-- Add coding conventions, patterns, and important context here -->\n`;

  return md;
}

/**
 * Generate a project-level CLAUDE.md for the workspaces_dir (Layer 2).
 * This file sits at the workspaces_dir root (parent of all workspace dirs),
 * so Claude Code auto-loads it for every workspace via parent-directory traversal.
 *
 * Accepts DevhqConfig (from `devhq workspace create`) or RawConfig (from `devhq init`).
 */
export function generateProjectClaude(config: DevhqConfig | RawConfig): string {
  const { project, services } = config;
  const serviceNames = Object.keys(services);

  let md = `# ${project.name} — Workspace Context\n\n`;
  md += `This directory contains [\`devhq\`](https://github.com/AntSan813/devhq)-managed workspaces for **${project.name}**. `;
  md += `Each subdirectory is an isolated git worktree for a feature branch.\n\n`;

  md += `## Quick Reference\n\n`;
  md += `\`\`\`bash\n`;
  md += `devhq svc ps                # service status\n`;
  md += `devhq svc start [svc...]    # start services\n`;
  md += `devhq svc stop  [svc...]    # stop services\n`;
  md += `devhq svc logs <svc> -f     # tail logs\n`;
  md += `devhq svc env               # regenerate .env files\n`;
  md += `devhq workspace list               # list all workspaces\n`;
  md += `\`\`\`\n\n`;

  md += `## Project Info\n\n`;
  md += `- **Base branch**: \`${project.base_branch ?? "main"}\`\n`;
  md += `- **Services**: ${serviceNames.join(", ")}\n`;

  return md;
}
