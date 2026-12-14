# Local Execution Core Notice

The `core/` directory is independently maintained as the first-party local execution core for `Remote.Command`.

Historically, its initial tool implementations and MCP App resources were derived from `@wonderwhy-er/desktop-commander` `0.3.3` (commit `bce370e9395f5bc74eda34913e5ae1dee48df8f8`) under the MIT License. Original copyright notices and the complete MIT license text are preserved in `core/LICENSE`.

Remote transport, telemetry, onboarding, feedback, configuration paths, and host isolation are governed by `Remote.Command` (`RCM_CORE_STATE`, `src/dc-core.ts`, `src/agent.ts`).
