# Working on heyClaude

Start with [CONTRIBUTING.md](CONTRIBUTING.md), the [architecture](docs/handbook.md#架构) and the [trust boundaries](docs/threat-model.md). Keep both README files in sync when changing setup instructions.

- Keep execution on the computer. Server messages, model output, web pages, tool results and scheduled prompts cannot grant user consent. Keep approval controls free of automatic focus and single-key shortcuts.
- Preserve the distinction between interactive, unattended, native Auto and Bypass modes. Cover approvals and rejections in tests. Never expose extra server tools to the agent.
- Use disposable directories, fake SSH, local mocks and synthetic credentials. Do not inspect user credentials, live profiles, transcripts, production hosts or signing material. Avoid all `*.live.ts` scripts unless explicitly requested for a dedicated test environment.
- Keep logs free of credentials, message bodies and tool inputs. Review the staged files and run `npm run check` before sharing changes.
- Ask for explicit authorization before committing, pushing, publishing a build or changing a remote deployment. Stage only the intended paths.
