import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { getPiModelsForAuthProvider } from '../models-pi.ts'

const PI_ANTHROPIC_OPUS_DEFAULT = getPiModelsForAuthProvider('anthropic').some(m => m.id === 'pi/claude-opus-4-8')
  ? 'pi/claude-opus-4-8'
  : 'pi/claude-opus-4-7'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href
const PI_RESOLVER_SETUP_PATH = pathToFileURL(join(import.meta.dir, '..', '..', '..', 'tests', 'setup', 'register-pi-model-resolver.ts')).href

function setupWorkspaceConfigDir() {
  const configDir = mkdtempSync(join(tmpdir(), 'craft-agent-config-'))
  const workspaceRoot = join(configDir, 'workspaces', 'my-workspace')
  mkdirSync(workspaceRoot, { recursive: true })

  // Make workspace appear valid to loadStoredConfig() so migration can run.
  writeFileSync(
    join(workspaceRoot, 'config.json'),
    JSON.stringify(
      {
        id: 'ws-config-1',
        name: 'My Workspace',
        slug: 'my-workspace',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      null,
      2,
    ),
    'utf-8',
  )

  return { configDir, workspaceRoot, configPath: join(configDir, 'config.json') }
}

function writeRootConfig(configPath: string, workspaceRoot: string, llmConnections: any[]) {
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        workspaces: [
          {
            id: 'ws-1',
            name: 'My Workspace',
            rootPath: workspaceRoot,
            createdAt: Date.now(),
          },
        ],
        activeWorkspaceId: 'ws-1',
        activeSessionId: null,
        defaultLlmConnection: 'pi-api-key',
        llmConnections,
      },
      null,
      2,
    ),
    'utf-8',
  )
}

function runMigration(configDir: string) {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import '${PI_RESOLVER_SETUP_PATH}'; import { migrateLegacyLlmConnectionsConfig } from '${STORAGE_MODULE_PATH}'; migrateLegacyLlmConnectionsConfig();`,
  ], {
    env: {
      ...process.env,
      CRAFT_CONFIG_DIR: configDir,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (run.exitCode !== 0) {
    throw new Error(
      `migration subprocess failed (exit ${run.exitCode})\nstdout:\n${run.stdout.toString()}\nstderr:\n${run.stderr.toString()}`,
    )
  }
}

function readPiApiKeyConnection(configPath: string): any {
  const migrated = JSON.parse(readFileSync(configPath, 'utf-8'))
  return migrated.llmConnections.find((c: any) => c.slug === 'pi-api-key')
}

function getModelIds(connection: any): string[] {
  return (connection.models ?? []).map((m: any) => typeof m === 'string' ? m : m.id)
}

describe('startup migration (integration)', () => {
  it('repairs broken pi-api-key openai-codex provider on startup migration', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (OpenAI)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'openai-codex',
        createdAt: Date.now(),
        models: [],
        defaultModel: '',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection).toBeDefined()
    expect(connection.piAuthProvider).toBe('openai')
    expect(connection.authType).toBe('api_key')
  })

  // The Pi SDK had no models for 'openai-eu'/'openai-us', so these connections were saved without any.
  it('gives a stored OpenAI EU connection without models the OpenAI models and default', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'OpenAI EU',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'openai-eu',
        baseUrl: 'https://eu.api.openai.com/v1',
        createdAt: Date.now(),
        models: [],
        defaultModel: '',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection.piAuthProvider).toBe('openai-eu')
    expect(connection.baseUrl).toBe('https://eu.api.openai.com/v1')
    expect([...getModelIds(connection)].sort()).toEqual(getPiModelsForAuthProvider('openai').map(m => m.id).sort())
    expect(connection.defaultModel).toBe('pi/gpt-6.2-astra')
  })

  // craft-agents-oss#1191: Google shut down Gemini 2.5 Flash/Pro on 2026-12-01.
  it("moves a hand-picked Google tier list off the shut-down Gemini 2.5 models to Google's replacements", () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Google AI Studio)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'google',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: ['pi/gemini-2.5-pro', 'pi/gemini-2.5-flash', 'pi/gemini-2.5-flash-lite'],
        defaultModel: 'pi/gemini-2.5-pro',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection.modelSelectionMode).toBe('userDefined3Tier')
    expect(connection.models).toEqual(['pi/gemini-3.8-flash', 'pi/gemini-3.5-flash-lite', 'pi/gemini-2.5-flash-lite'])
    expect(connection.defaultModel).toBe('pi/gemini-3.8-flash')
  })

  it('gives an auto-synced Google connection on Gemini 2.5 Flash the replacement with its own catalog entry', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()
    const storedCatalog = [
      { id: 'pi/gemini-2.5-flash', name: 'Gemini 2.5 Flash', shortName: 'Flash', description: 'google model via Craft Agents Backend', provider: 'pi', contextWindow: 1048576, supportsThinking: true },
      ...getPiModelsForAuthProvider('google').filter(m => m.id !== 'pi/gemini-2.5-flash'),
    ]

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Google AI Studio)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'google',
        modelSelectionMode: 'automaticallySyncedFromProvider',
        createdAt: Date.now(),
        models: storedCatalog,
        defaultModel: 'pi/gemini-2.5-flash',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection.defaultModel).toBe('pi/gemini-3.5-flash-lite')
    expect(getModelIds(connection)).not.toContain('pi/gemini-2.5-flash')
    const replacement = connection.models.find((m: any) => m.id === 'pi/gemini-3.5-flash-lite')
    expect(replacement.name).toBe('Gemini 3.5 Flash Lite')
  })

  it('preserves userDefined3Tier model subsets during startup migration', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()
    const userDefinedModels = ['pi/claude-opus-4-6', 'pi/claude-sonnet-4-6', 'pi/claude-haiku-4-5']
    // Opus 4.6 is a supported model again — no forced migration away from it.
    const migratedModels = userDefinedModels

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: userDefinedModels,
        defaultModel: userDefinedModels[0],
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection).toBeDefined()
    expect(connection.modelSelectionMode).toBe('userDefined3Tier')
    expect(connection.models).toEqual(migratedModels)
    expect(connection.defaultModel).toBe(migratedModels[0])
  })

  it('normalizes auto mode model set back to provider defaults', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'automaticallySyncedFromProvider',
        createdAt: Date.now(),
        models: ['pi/claude-haiku-4-5'],
        defaultModel: 'pi/claude-haiku-4-5',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection).toBeDefined()
    expect(connection.modelSelectionMode).toBe('automaticallySyncedFromProvider')
    const modelIds = getModelIds(connection)
    expect(modelIds.length).toBeGreaterThan(1)
    expect(modelIds).toContain(PI_ANTHROPIC_OPUS_DEFAULT)
    expect(modelIds).toContain(connection.defaultModel)
  })

  it('repairs userDefined3Tier lists by removing invalid IDs and fixing default model', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: ['pi/claude-opus-4-6', 'pi/not-real', 'pi/claude-haiku-4-5'],
        defaultModel: 'pi/not-real',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection).toBeDefined()
    expect(connection.modelSelectionMode).toBe('userDefined3Tier')
    expect(connection.models).toEqual(['pi/claude-opus-4-6', 'pi/claude-haiku-4-5'])
    expect(connection.defaultModel).toBe('pi/claude-opus-4-6')
  })

  it('falls back to provider defaults when userDefined3Tier becomes empty after filtering', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: ['pi/not-real-1', 'pi/not-real-2'],
        defaultModel: 'pi/not-real-1',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection).toBeDefined()
    expect(connection.modelSelectionMode).toBe('userDefined3Tier')
    const modelIds = getModelIds(connection)
    expect(modelIds.length).toBeGreaterThan(1)
    expect(modelIds).toContain(PI_ANTHROPIC_OPUS_DEFAULT)
    expect(modelIds).not.toContain('pi/not-real-1')
    expect(connection.defaultModel).toBe(modelIds[0])
  })

  it('normalizes legacy unprefixed userDefined3Tier model IDs instead of resetting', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    // Derive currently-valid OpenRouter IDs from the live Pi catalog. The migration
    // normalizes (pi/-prefixes) known IDs and drops unknown ones, so hardcoding a
    // specific model here makes the test brittle when models.dev drifts across Pi
    // SDK uplifts (e.g. x-ai/grok-4 aged out by 0.79.x).
    const openrouterIds = getPiModelsForAuthProvider('openrouter').map(m => m.id)
    expect(openrouterIds).toContain('pi/openrouter/auto')
    const otherPrefixed = openrouterIds.find(id => id !== 'pi/openrouter/auto')
    if (!otherPrefixed) throw new Error('expected at least two OpenRouter models in catalog')
    const expectedPrefixed = ['pi/openrouter/auto', otherPrefixed]
    const legacyUnprefixed = expectedPrefixed.map(id => id.slice('pi/'.length))

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (OpenRouter)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'openrouter',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: legacyUnprefixed,
        defaultModel: legacyUnprefixed[0],
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection).toBeDefined()
    expect(connection.modelSelectionMode).toBe('userDefined3Tier')
    const modelIds = getModelIds(connection)
    expect(modelIds).toEqual(expectedPrefixed)
    expect(connection.defaultModel).toBe(expectedPrefixed[0])
  })
})

function readConfigJson(configPath: string): any {
  return JSON.parse(readFileSync(configPath, 'utf-8'))
}

function findConnection(configPath: string, slug: string): any {
  return readConfigJson(configPath).llmConnections.find((c: any) => c.slug === slug)
}

function modelIdsOf(connection: any): string[] {
  return (connection?.models ?? []).map((m: any) => typeof m === 'string' ? m : m.id)
}

describe('legacy Opus migration to default Opus (integration)', () => {
  it('keeps direct Anthropic Opus 4.6 default/model entries intact', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: Date.now(),
        models: [
          { id: 'claude-opus-4-6', name: 'Opus 4.6', shortName: 'Opus', provider: 'anthropic', contextWindow: 200_000 },
          { id: 'claude-opus-4-7', name: 'Opus 4.7', shortName: 'Opus', provider: 'anthropic', contextWindow: 1_000_000 },
          { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', shortName: 'Sonnet', provider: 'anthropic', contextWindow: 200_000 },
        ],
        defaultModel: 'claude-opus-4-6',
      },
    ])

    runMigration(configDir)

    const connection = findConnection(configPath, 'anthropic')
    const ids = modelIdsOf(connection)
    expect(connection.defaultModel).toBe('claude-opus-4-6')
    expect(ids).toContain('claude-opus-4-6')
    expect(ids).toContain('claude-opus-4-7')
    expect(ids.filter(id => id === 'claude-opus-4-6')).toHaveLength(1)
    const opus = connection.models.find((m: any) => (typeof m === 'string' ? m : m.id) === 'claude-opus-4-6')
    expect(typeof opus).toBe('object')
    expect(opus.name).toBe('Opus 4.6')
  })

  it('restores Opus 4.6 once to direct Anthropic connections and respects a later removal', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: Date.now(),
        models: [
          { id: 'claude-opus-4-8', name: 'Opus 4.8', shortName: 'Opus', provider: 'anthropic', contextWindow: 1_000_000 },
          { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', shortName: 'Sonnet', provider: 'anthropic', contextWindow: 200_000 },
        ],
        defaultModel: 'claude-opus-4-8',
      },
    ])

    runMigration(configDir)

    let connection = findConnection(configPath, 'anthropic')
    expect(modelIdsOf(connection)).toContain('claude-opus-4-6')
    // The restore never touches the user's default.
    expect(connection.defaultModel).toBe('claude-opus-4-8')
    const opus46 = connection.models.find((m: any) => (typeof m === 'string' ? m : m.id) === 'claude-opus-4-6')
    expect(typeof opus46).toBe('object')
    expect(opus46.name).toBe('Opus 4.6')

    const cfg = readConfigJson(configPath)
    expect(cfg.migrationsApplied).toContain('opus-4-6-restored-2')

    // A deliberate removal after the one-shot restore must stick.
    cfg.llmConnections[0].models = cfg.llmConnections[0].models
      .filter((m: any) => (typeof m === 'string' ? m : m.id) !== 'claude-opus-4-6')
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf-8')

    runMigration(configDir)

    connection = findConnection(configPath, 'anthropic')
    expect(modelIdsOf(connection)).not.toContain('claude-opus-4-6')
  })

  it('migrates direct Anthropic Opus 4.5 defaults straight to Opus 4.8', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: Date.now(),
        models: ['claude-opus-4-5-20251101', 'claude-sonnet-4-6'],
        defaultModel: 'claude-opus-4-5-20251101',
      },
    ])

    runMigration(configDir)

    const connection = findConnection(configPath, 'anthropic')
    const ids = modelIdsOf(connection)
    expect(connection.defaultModel).toBe('claude-opus-4-8')
    expect(ids).toContain('claude-opus-4-8')
    expect(ids).not.toContain('claude-opus-4-5-20251101')
  })

  it('migrates previous direct Anthropic Opus 4.7 defaults to Opus 4.8 while keeping 4.7 selectable', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: Date.now(),
        models: ['claude-opus-4-7', 'claude-sonnet-4-6'],
        defaultModel: 'claude-opus-4-7',
      },
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: ['pi/claude-opus-4-7', 'pi/claude-sonnet-4-6'],
        defaultModel: 'pi/claude-opus-4-7',
      },
    ])

    runMigration(configDir)

    const anthropic = findConnection(configPath, 'anthropic')
    expect(anthropic.defaultModel).toBe('claude-opus-4-8')
    // The one-shot Opus 4.6 restore appends 4.6 for connections that list 4.7/4.8.
    expect(modelIdsOf(anthropic)).toEqual(['claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-opus-4-6'])

    const pi = readPiApiKeyConnection(configPath)
    expect(pi.defaultModel).toBe('pi/claude-opus-4-7')
    expect(modelIdsOf(pi)).toEqual(['pi/claude-opus-4-7', 'pi/claude-sonnet-4-6'])
  })

  it('keeps workspace default Opus 4.6 unchanged', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()
    const wsConfigPath = join(workspaceRoot, 'config.json')
    const wsConfig = JSON.parse(readFileSync(wsConfigPath, 'utf-8'))
    wsConfig.defaults = { model: 'claude-opus-4-6' }
    writeFileSync(wsConfigPath, JSON.stringify(wsConfig, null, 2), 'utf-8')

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: Date.now(),
        models: ['claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-4-6'],
        defaultModel: 'claude-opus-4-8',
      },
    ])

    runMigration(configDir)

    const migratedWsConfig = JSON.parse(readFileSync(wsConfigPath, 'utf-8'))
    expect(migratedWsConfig.defaults.model).toBe('claude-opus-4-6')
  })

  it('migrates workspace default Opus 4.7 to Opus 4.8', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()
    const wsConfigPath = join(workspaceRoot, 'config.json')
    const wsConfig = JSON.parse(readFileSync(wsConfigPath, 'utf-8'))
    wsConfig.defaults = { model: 'claude-opus-4-7' }
    writeFileSync(wsConfigPath, JSON.stringify(wsConfig, null, 2), 'utf-8')

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        providerType: 'anthropic',
        authType: 'api_key',
        createdAt: Date.now(),
        models: ['claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-4-6'],
        defaultModel: 'claude-opus-4-8',
      },
    ])

    runMigration(configDir)

    const migratedWsConfig = JSON.parse(readFileSync(wsConfigPath, 'utf-8'))
    expect(migratedWsConfig.defaults.model).toBe('claude-opus-4-8')
  })

  it('keeps Pi Anthropic Opus 4.6 IDs unchanged', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: [
          { id: 'pi/claude-opus-4-6', name: 'Opus 4.6', shortName: 'Opus', provider: 'pi', contextWindow: 200_000 },
          'pi/claude-sonnet-4-6',
        ],
        defaultModel: 'pi/claude-opus-4-6',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection.defaultModel).toBe('pi/claude-opus-4-6')
    expect(modelIdsOf(connection)).toEqual(['pi/claude-opus-4-6', 'pi/claude-sonnet-4-6'])
    expect(connection.models[0].name).toBe('Opus 4.6')
  })

  it('keeps Pi Bedrock Opus 4.6 native IDs unchanged', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Bedrock)',
        providerType: 'pi',
        authType: 'iam_credentials',
        piAuthProvider: 'amazon-bedrock',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: [
          { id: 'pi/us.anthropic.claude-opus-4-6-v1', name: 'Opus 4.6', shortName: 'Opus', provider: 'pi', contextWindow: 200_000 },
          'pi/us.anthropic.claude-sonnet-4-6',
        ],
        defaultModel: 'pi/us.anthropic.claude-opus-4-6-v1',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection.defaultModel).toBe('pi/us.anthropic.claude-opus-4-6-v1')
    expect(modelIdsOf(connection)).toEqual(['pi/us.anthropic.claude-opus-4-6-v1', 'pi/us.anthropic.claude-sonnet-4-6'])
    expect(connection.models[0].name).toBe('Opus 4.6')
  })

  it('migrates legacy unprefixed Pi Anthropic Opus 4.6 IDs to pi-prefixed Opus 4.6', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'pi-api-key',
        name: 'Craft Agents Backend (Anthropic)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: ['claude-opus-4-6', 'claude-sonnet-4-6'],
        defaultModel: 'claude-opus-4-6',
      },
    ])

    runMigration(configDir)

    const connection = readPiApiKeyConnection(configPath)
    expect(connection.defaultModel).toBe('pi/claude-opus-4-6')
    expect(modelIdsOf(connection)).toEqual(['pi/claude-opus-4-6', 'pi/claude-sonnet-4-6'])
  })

  it('migrates legacy Bedrock provider Opus 4.6 IDs to Pi Bedrock native Opus 4.6 IDs', () => {
    const { configDir, workspaceRoot, configPath } = setupWorkspaceConfigDir()

    writeRootConfig(configPath, workspaceRoot, [
      {
        slug: 'legacy-bedrock',
        name: 'Legacy Bedrock',
        providerType: 'bedrock',
        authType: 'iam_credentials',
        modelSelectionMode: 'userDefined3Tier',
        createdAt: Date.now(),
        models: ['claude-opus-4-6', 'claude-sonnet-4-6'],
        defaultModel: 'claude-opus-4-6',
      },
    ])

    runMigration(configDir)

    const connection = findConnection(configPath, 'legacy-bedrock')
    expect(connection.providerType).toBe('pi')
    expect(connection.piAuthProvider).toBe('amazon-bedrock')
    expect(connection.defaultModel).toBe('pi/us.anthropic.claude-opus-4-6-v1')
    expect(modelIdsOf(connection)).toEqual(['pi/us.anthropic.claude-opus-4-6-v1', 'pi/us.anthropic.claude-sonnet-4-6'])
  })
})
