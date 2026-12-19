import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { join } from "path";
import { homedir } from "os";
import { existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from "fs";
import { debug } from "../utils/debug";
import { getProxyEnvVars } from "../config/proxy-env.ts";
import { getGitBashPath } from "../config/storage.ts";

declare const CRAFT_AGENT_CLI_VERSION: string | undefined;

let customPathToClaudeCodeExecutable: string | null = null;
let claudeConfigChecked = false;

// UTF-8 BOM character — Windows editors/processes sometimes prepend this to files.
// JSON parsers reject BOM, but the file content after BOM may be valid JSON.
const UTF8_BOM = '\uFEFF';

/**
 * Ensure ~/.claude.json exists and contains valid, BOM-free JSON before
 * the SDK subprocess starts.
 *
 * Background: The SDK's Claude Code executable reads this file on startup. If it's missing
 * (with a .backup file present), empty, BOM-prefixed, or contains invalid JSON,
 * the executable writes plain-text error/recovery messages to process.stdout.
 * The SDK transport expects only JSON on stdout, so any plain text causes:
 *   "CLI output was not valid JSON"
 *
 * Known causes of corruption (from claude-code GitHub issues):
 *   - UTF-8 BOM encoding on Windows (#14442) — editors/auth writes add BOM prefix
 *   - Empty file from crash during write (#2593) — CLI truncates before writing
 *   - Race condition with concurrent sessions (#18998) — no file locking
 *   - Missing file with stale .backup — CLI writes recovery instructions to stdout
 *
 * This runs once per process lifetime (not on every message), unless
 * resetClaudeConfigCheck() is called to force a re-check after error recovery.
 */
function ensureClaudeConfig(): void {
    if (claudeConfigChecked) return;
    claudeConfigChecked = true;

    const configPath = join(homedir(), '.claude.json');

    // Clean up stale .backup file — if present and .claude.json is missing,
    // the Claude Code executable writes "A backup file exists at..." to stdout, crashing the SDK.
    // We remove it so the executable sees a clean "missing file" state (which it handles silently).
    const backupPath = `${configPath}.backup`;
    if (existsSync(backupPath)) {
        try {
            unlinkSync(backupPath);
            debug('[options] Removed stale ~/.claude.json.backup');
        } catch (err) {
            debug(`[options] Failed to remove ~/.claude.json.backup: ${err}`);
        }
    }

    // Clean up .corrupted.* files — these accumulate on Windows and signal
    // to Claude Code that a previous corruption was detected, altering its stdout output.
    try {
        const homeDir = homedir();
        const files = readdirSync(homeDir);
        for (const file of files) {
            if (file.startsWith('.claude.json.corrupted.')) {
                try {
                    unlinkSync(join(homeDir, file));
                    debug(`[options] Removed stale ${file}`);
                } catch { /* best effort */ }
            }
        }
    } catch {
        // If we can't read homedir, we'll still try the main repair below
    }

    // If file doesn't exist, create it with minimal valid JSON.
    // The CLI handles truly missing files (no backup) silently, but creating
    // the file is safer — it prevents any future backup-related stdout pollution.
    if (!existsSync(configPath)) {
        debug('[options] ~/.claude.json missing, creating with {}');
        writeConfigSafe(configPath, '{}');
        return;
    }

    // File exists — read and validate
    try {
        const raw = readFileSync(configPath, 'utf-8');

        // Strip UTF-8 BOM if present (common on Windows — see claude-code#14442).
        // The BOM is valid UTF-8 but invalid as a JSON start character, so the CLI
        // rejects the file and writes an error to stdout.
        const content = raw.startsWith(UTF8_BOM) ? raw.slice(1) : raw;
        const hasBom = raw !== content;

        if (content.trim().length === 0) {
            // Empty file (or BOM-only) — write minimal valid JSON
            debug(`[options] ~/.claude.json is empty${hasBom ? ' (had BOM)' : ''}, resetting to {}`);
            writeConfigSafe(configPath, '{}');
            return;
        }

        // Try to parse the (BOM-stripped) content
        JSON.parse(content);

        if (hasBom) {
            // Valid JSON but had BOM prefix — rewrite without BOM to prevent
            // the CLI from rejecting it. Preserves all existing config data.
            debug('[options] ~/.claude.json had UTF-8 BOM, rewriting without BOM');
            writeConfigSafe(configPath, content);
        }
        // else: valid JSON, no BOM — nothing to do
    } catch {
        // File exists but contains invalid JSON — reset to minimal valid state.
        // This loses user's CLI config but prevents the subprocess crash.
        debug('[options] ~/.claude.json is corrupted, resetting to {}');
        writeConfigSafe(configPath, '{}');
    }
}

/**
 * Write content to a config file with retry logic for Windows.
 * On Windows, files can be temporarily locked by antivirus scanners,
 * Windows Search indexer, or other processes — retry once after a brief delay.
 */
function writeConfigSafe(configPath: string, content: string): void {
    try {
        writeFileSync(configPath, content, 'utf-8');
    } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        // EBUSY = file in use, EPERM = permission denied (often transient on Windows)
        if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EPERM')) {
            debug(`[options] Write failed with ${code}, retrying after 100ms...`);
            // Synchronous sleep — acceptable here since this runs once at startup
            const start = Date.now();
            while (Date.now() - start < 100) { /* busy wait */ }
            try {
                writeFileSync(configPath, content, 'utf-8');
                debug('[options] Retry succeeded');
            } catch (retryErr) {
                debug(`[options] Retry also failed: ${retryErr}`);
            }
        } else {
            debug(`[options] Failed to write ~/.claude.json: ${err}`);
        }
    }
}

/**
 * Reset the once-per-process guard so ensureClaudeConfig() runs again.
 * Called from the error handler when a config corruption crash is detected
 * at runtime — allows auto-repair before retrying the session.
 */
export function resetClaudeConfigCheck(): void {
    claudeConfigChecked = false;
}

/**
 * Override the path to the Claude Code executable.
 *
 * Since SDK 0.2.113 this is the **native** `claude` binary shipped via the
 * platform-specific optional dependency (`@anthropic-ai/claude-agent-sdk-{platform}-{arch}`),
 * not a JS file. Override is only needed when the SDK can't auto-discover the
 * binary — typically packaged Electron builds where module resolution from
 * `sdk.mjs` doesn't find the per-platform package.
 */
export function setPathToClaudeCodeExecutable(path: string) {
    customPathToClaudeCodeExecutable = path;
}

/**
 * Read the currently-configured custom path (set via setPathToClaudeCodeExecutable).
 *
 * Returns `undefined` (not `null`) so callers can pass it directly into SDK option
 * fields typed `string | undefined`. The CLI/dev-runtime path that doesn't go
 * through the custom setter is captured at SDK options-build time in claude-agent.ts.
 */
export function getPathToClaudeCodeExecutable(): string | undefined {
    return customPathToClaudeCodeExecutable ?? undefined;
}

/**
 * Env vars that carry Claude credentials or API routing. The host env may hold another
 * connection's values: those `ClaudeAgent.postInit` wrote to the shared `process.env` (the next
 * session's postInit overwrites them), and any the login shell exported (`ANTHROPIC_AUTH_TOKEN`,
 * a cloud provider or gateway switch), which the CLI prefers over the connection's own key or token.
 * The provider switches are every `CLAUDE_CODE_USE_*` flag the bundled CLI checks before using
 * the first-party API (claude-subprocess-env.test.ts compares them with the binary); its other
 * `CLAUDE_CODE_USE_*` flags turn on features, so this list is explicit rather than a prefix.
 */
export const CLAUDE_AUTH_ENV_KEYS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_UNIX_SOCKET',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
    'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
    'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_GATEWAY',
] as const;

/**
 * Get default SDK options for spawning the Claude Code subprocess.
 *
 * @param envOverrides - Per-session environment variable overrides.
 *   These are spread AFTER process.env so they take precedence.
 *   Used to pass per-session config like ANTHROPIC_BASE_URL that would
 *   otherwise be clobbered by concurrent sessions mutating process.env.
 * @param connectionEnv - The session's own connection variables (`resolveAuthEnvVars`). When
 *   given, they replace every {@link CLAUDE_AUTH_ENV_KEYS} variable, so the CLI never starts
 *   with another session's credentials or endpoint left in process.env, or the shell's.
 */
export function buildClaudeSubprocessEnv(
    envOverrides?: Record<string, string>,
    connectionEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...getProxyEnvVars(),
        ...envOverrides,
        // Propagate debug mode from argv flag OR existing env var
        CRAFT_DEBUG: (process.argv.includes('--debug') || process.env.CRAFT_DEBUG === '1') ? '1' : '0',
    };
    if (connectionEnv) {
        for (const key of CLAUDE_AUTH_ENV_KEYS) delete env[key];
        Object.assign(env, connectionEnv);
    }

    // SDK 0.3.268 (Claude Code 2.1.268) stopped offering the task-tracking tools
    // (TodoWrite and the Task* family) by default on Opus ≤4.7, Sonnet ≤4.6 and
    // Haiku 4.5. Craft renders TodoWrite in the transcript regardless of model, so
    // keep the tools available everywhere. No-op on models that still get them.
    if (env.CLAUDE_CODE_ENABLE_TODO_TOOLS === undefined) {
        env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
    }

    // Claude Code 2.1.304 turned tool search on behind a custom ANTHROPIC_BASE_URL: every MCP tool
    // (the session and source tools) goes behind ToolSearch, and the model loads their schemas through
    // `tool_reference` blocks. A gateway that refuses that costs three refused requests per CLI process
    // before it retries without (measured on 2.1.316); one that passes the fields on without supporting
    // them may never give the model those tools. Keep it off there, as before. An explicit value wins.
    if (env.ENABLE_TOOL_SEARCH === undefined && isThirdPartyBaseUrl(env.ANTHROPIC_BASE_URL)) {
        env.ENABLE_TOOL_SEARCH = 'false';
    }

    // When the model's safeguards keep stopping a reply, Claude Code answers it again on a fallback
    // model and keeps the session on it. Behind a third-party endpoint that model is
    // `ANTHROPIC_DEFAULT_OPUS_MODEL` or else `claude-opus-4-8` (Claude Code 2.1.316), whatever the
    // connection's own model is called, and the endpoint may not serve it: every turn after the switch
    // would fail. There the refusal ends the turn with its explanation instead. An explicit value wins.
    if (env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK === undefined && isThirdPartyBaseUrl(env.ANTHROPIC_BASE_URL)) {
        env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK = '1';
    }

    // Windows: point the SDK's Bash tool at the user-configured Git Bash if set.
    // The SDK otherwise falls back to a hardcoded Program Files search that misses
    // per-user installs (e.g. AppData\Local\Programs\Git) → "No bash shell found"
    // (#935). Only fill when unset so a live-validated value (startup/CHECK) wins.
    if (process.platform === 'win32' && !env.CLAUDE_CODE_GIT_BASH_PATH) {
        const gitBash = getGitBashPath()?.trim();
        if (gitBash) env.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
    }

    // Bedrock must never be routed through the Claude SDK path.
    // Strip only Claude-specific Bedrock routing vars here; keep generic AWS_*
    // untouched so user shell/tooling behavior inside the subprocess remains intact.
    delete env.CLAUDE_CODE_USE_BEDROCK;
    delete env.AWS_BEARER_TOKEN_BEDROCK;
    delete env.ANTHROPIC_BEDROCK_BASE_URL;

    // Pin the spawned CLI to its compiled-in feature-gate defaults so remote
    // config cannot silently change subprocess behavior between runs. In
    // particular, whether a Task subagent launches synchronously (blocking) or
    // asynchronously (fire-and-forget) is gated by a remote GrowthBook flag
    // (`tengu_amber_heron`, compiled default off). When that gate flips on,
    // subagents launch async by default even without `run_in_background: true`;
    // such launches die with the SDK subprocess and are invisible to callers
    // that track only explicitly-backgrounded tasks. Setting DISABLE_GROWTHBOOK
    // makes the CLI resolve every gate to its compiled default, so behavior is
    // reproducible and cannot change mid-flight via remote config. Explicit
    // `run_in_background: true` still works, unlike the blunter
    // CLAUDE_CODE_DISABLE_BACKGROUND_TASKS which removes the parameter entirely.
    // An existing value (from the environment or envOverrides) is respected.
    if (env.DISABLE_GROWTHBOOK === undefined) {
        env.DISABLE_GROWTHBOOK = '1';
    }

    return env;
}

/** A base URL that is not Anthropic's own API (an Anthropic-compatible gateway or local runtime). */
function isThirdPartyBaseUrl(baseUrl: string | undefined): boolean {
    if (!baseUrl?.trim()) return false;
    try {
        const host = new URL(baseUrl.trim()).hostname.toLowerCase();
        return host !== 'anthropic.com' && !host.endsWith('.anthropic.com');
    } catch {
        return true;
    }
}

/** Filename of the per-platform native Claude binary inside its npm package. */
function nativeBinaryName(): string {
    return process.platform === 'win32' ? 'claude.exe' : 'claude';
}

export function getDefaultOptions(envOverrides?: Record<string, string>, connectionEnv?: Record<string, string>): Partial<Options> {
    // Repair corrupted ~/.claude.json before the SDK subprocess reads it
    ensureClaudeConfig();

    return {
        ...claudeExecutableOption(),
        env: buildClaudeSubprocessEnv(envOverrides, connectionEnv),
        // Inline `settings` (the compaction window) reach Claude Code in its initialize
        // request, not on its command line, where other users of the machine can read
        // them. Every executable Craft starts is the Claude Code shipped with this SDK
        // (2.1.327 or newer reads them there). The SDK's default is still 'argv', and
        // since 0.3.345 it warns (CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED) when an app that
        // sets pathToClaudeCodeExecutable, as packaged builds do, leaves this unset.
        settingsDelivery: 'initialize',
    };
}

/** Which native `claude` binary the SDK runs; empty = the SDK finds its own. */
function claudeExecutableOption(): Pick<Options, 'pathToClaudeCodeExecutable'> {
    // If custom path is set (e.g., for Electron packaged build), point the SDK at it.
    // This is the native `claude` binary, not a JS file.
    if (customPathToClaudeCodeExecutable) {
        return { pathToClaudeCodeExecutable: customPathToClaudeCodeExecutable };
    }

    // Standalone CLI distribution (`scripts/install.sh`) lays the per-version
    // SDK out at ~/.local/share/craft/versions/<version>/claude-agent-sdk/<binary>
    if (typeof CRAFT_AGENT_CLI_VERSION !== 'undefined' && CRAFT_AGENT_CLI_VERSION != null) {
        const baseDir = join(homedir(), '.local', 'share', 'craft', 'versions', CRAFT_AGENT_CLI_VERSION);
        return { pathToClaudeCodeExecutable: join(baseDir, 'claude-agent-sdk', nativeBinaryName()) };
    }

    // Default: let the SDK auto-discover the native binary via standard
    // node_modules resolution from `sdk.mjs`. The matching platform package
    // (e.g. `@anthropic-ai/claude-agent-sdk-darwin-arm64`) is installed via
    // optionalDependencies.
    return {};
}

/**
 * Options for tool-less text completions (titles, summaries, `call_llm`,
 * connection and URL validation probes).
 *
 * - `tools: []` drops every built-in tool. Omitting `tools` hands these
 *   one-shot queries the full Claude Code tool set (Bash, Write, Edit, …),
 *   which costs input tokens on every call. `outputFormat` keeps working: the
 *   SDK still registers its `StructuredOutput` tool (verified on 0.3.302). Since
 *   0.3.302 a refused response is an error result with no `structured_output`
 *   (`consumeLlmQueryMessages` reports it as a warning).
 * - `permissionMode: 'default'` pins the mode. Since SDK 0.3.286 an omitted
 *   mode is no longer forced to `'default'`; Claude Code picks the user's
 *   `permissions.defaultMode` from the settings it loads, else `'auto'`.
 */
export function getTextCompletionOptions(envOverrides?: Record<string, string>, connectionEnv?: Record<string, string>): Partial<Options> {
    return {
        ...getDefaultOptions(envOverrides, connectionEnv),
        tools: [],
        permissionMode: 'default',
    };
}
