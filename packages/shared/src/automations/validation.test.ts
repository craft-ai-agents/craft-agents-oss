/**
 * Tests for validation.ts
 */

import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAutomations, validateAutomationsConfig, validateAutomationsContent } from './validation.ts';
import { AutomationsConfigSchema, PromptActionSchema } from './schemas.ts';
import { resolveAutomationsConfigPath } from './resolve-config-path.ts';
import { createProject } from '../projects/storage.ts';

describe('validation', () => {
  describe('validateAutomationsConfig', () => {
    it('should accept a valid config', () => {
      const config = {
        automations: {
          SessionStatusChange: [{
            matcher: 'done',
            actions: [{ type: 'prompt', prompt: 'echo done' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.config).not.toBeNull();
    });

    it('should accept an empty automations object', () => {
      const result = validateAutomationsConfig({ automations: {} });
      expect(result.valid).toBe(true);
    });

    it('should reject non-object input', () => {
      const result = validateAutomationsConfig('not an object');
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should accept config without automations key (defaults to empty)', () => {
      // The schema provides a default empty automations object
      const result = validateAutomationsConfig({});
      expect(result.valid).toBe(true);
      expect(result.config?.automations).toEqual({});
    });

    it('should accept config with prompt actions', () => {
      const config = {
        automations: {
          SchedulerTick: [{
            cron: '0 9 * * *',
            actions: [{ type: 'prompt', prompt: 'Good morning!' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
    });

    it('should accept config with disabled matchers', () => {
      const config = {
        automations: {
          LabelAdd: [{
            enabled: false,
            matcher: 'bug',
            actions: [{ type: 'prompt', prompt: 'echo disabled' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
    });

    it('should accept config with optional name field', () => {
      const config = {
        automations: {
          SchedulerTick: [{
            name: 'Daily Weather Report',
            cron: '0 8 * * *',
            actions: [{ type: 'prompt', prompt: 'Check the weather' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
    });

    it('should accept thinkingLevel on prompt actions', () => {
      const config = {
        automations: {
          LabelAdd: [{
            matcher: 'review',
            actions: [{ type: 'prompt', prompt: 'Audit changes', thinkingLevel: 'high' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
      const action = result.config?.automations.LabelAdd?.[0]?.actions[0];
      expect(action).toMatchObject({ thinkingLevel: 'high' });
    });

    it('PromptActionSchema rejects invalid thinkingLevel values', () => {
      // ActionDefinitionSchema has a passthrough fallback that absorbs malformed
      // actions (so old configs with unknown action types don't crash). To verify
      // the schema's own contract for thinkingLevel, parse with PromptActionSchema
      // directly — that's the strict path.
      const result = PromptActionSchema.safeParse({
        type: 'prompt', prompt: 'echo', thinkingLevel: 'extreme',
      });
      expect(result.success).toBe(false);
    });

    it('should migrate legacy thinkingLevel "think" to "medium"', () => {
      // Mirrors the workspace-default migration in config/validators.ts so persisted
      // 'think' values from old configs don't break automation parsing.
      const config = {
        automations: {
          LabelAdd: [{
            matcher: 'review',
            actions: [{ type: 'prompt', prompt: 'echo', thinkingLevel: 'think' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
      const action = result.config?.automations.LabelAdd?.[0]?.actions[0];
      expect(action).toMatchObject({ thinkingLevel: 'medium' });
    });

    it('should accept prompt actions without thinkingLevel (backward compat)', () => {
      const config = {
        automations: {
          LabelAdd: [{
            matcher: 'review',
            actions: [{ type: 'prompt', prompt: 'echo' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(true);
      const action = result.config?.automations.LabelAdd?.[0]?.actions[0];
      expect(action).toEqual({ type: 'prompt', prompt: 'echo' });
    });

    it('should reject state conditions with no operator', () => {
      const config = {
        automations: {
          LabelAdd: [{
            conditions: [{ condition: 'state', field: 'mode' }],
            actions: [{ type: 'prompt', prompt: 'test' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.includes('at least one operator'))).toBe(true);
    });

    it('should reject state conditions with conflicting operator groups', () => {
      const config = {
        automations: {
          LabelAdd: [{
            conditions: [{ condition: 'state', field: 'mode', value: 'ask', not_value: 'safe' }],
            actions: [{ type: 'prompt', prompt: 'test' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.includes('exactly one operator group'))).toBe(true);
    });

    it('should reject semantically invalid time values in object validation path', () => {
      const config = {
        automations: {
          LabelAdd: [{
            conditions: [{ condition: 'time', after: '25:61' }],
            actions: [{ type: 'prompt', prompt: 'test' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.includes('Invalid time value'))).toBe(true);
    });

    it('should reject condition nesting beyond maximum depth', () => {
      let nested: unknown = { condition: 'state', field: 'mode', value: 'ask' };
      for (let i = 0; i < 9; i++) {
        nested = { condition: 'and', conditions: [nested] };
      }

      const config = {
        automations: {
          LabelAdd: [{
            conditions: [nested],
            actions: [{ type: 'prompt', prompt: 'test' }],
          }],
        },
      };
      const result = validateAutomationsConfig(config);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.includes('exceeds maximum depth'))).toBe(true);
    });
  });

  describe('validateAutomationsContent', () => {
    it('should accept valid JSON config', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: 'bug',
            actions: [{ type: 'prompt', prompt: 'echo bug' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should reject invalid JSON', () => {
      const result = validateAutomationsContent('not json{');
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toContain('Invalid JSON');
    });

    it('should reject ReDoS patterns (nested quantifiers)', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: '(a+)+',
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.message.includes('ReDoS'))).toBe(true);
    });

    it('should reject ReDoS patterns (repeated alternation)', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: '(a|b)+',
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
    });

    it('should reject ReDoS patterns (repeated greedy quantifiers)', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: '.*.*',
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
    });

    it('should reject invalid regex syntax', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: '[invalid',
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.message.includes('Invalid regex'))).toBe(true);
    });

    it('should reject regex patterns that are too long', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: 'a'.repeat(501),
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.message.includes('too long'))).toBe(true);
    });

    it('should reject invalid cron expressions', () => {
      const json = JSON.stringify({
        automations: {
          SchedulerTick: [{
            cron: 'not a cron',
            actions: [{ type: 'prompt', prompt: 'echo tick' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.message.includes('Invalid cron'))).toBe(true);
    });

    it('should reject invalid timezone', () => {
      const json = JSON.stringify({
        automations: {
          SchedulerTick: [{
            cron: '0 9 * * *',
            timezone: 'Not/A/Timezone',
            actions: [{ type: 'prompt', prompt: 'echo tick' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.message.includes('Invalid timezone'))).toBe(true);
    });

    it('should warn about allow-all permission mode', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            permissionMode: 'allow-all',
            actions: [{ type: 'prompt', prompt: 'echo danger' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(true); // Warning, not error
      expect(result.warnings.some(w => w.message.includes('allow-all'))).toBe(true);
    });

    it('should warn about empty automations config', () => {
      const json = JSON.stringify({ automations: {} });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(true);
      expect(result.warnings.some(w => w.message.includes('No automations configured'))).toBe(true);
    });

    it('should warn when cron is used on non-SchedulerTick event', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            cron: '0 9 * * *',
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.warnings.some(w => w.message.includes('SchedulerTick'))).toBe(true);
    });

    it('should accept valid simple regex patterns', () => {
      const json = JSON.stringify({
        automations: {
          LabelAdd: [{
            matcher: 'bug|feature|fix',
            actions: [{ type: 'prompt', prompt: 'echo matched' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(true);
    });

    it('should accept valid cron with timezone', () => {
      const json = JSON.stringify({
        automations: {
          SchedulerTick: [{
            cron: '15 16 * * *',
            timezone: 'Europe/Budapest',
            actions: [{ type: 'prompt', prompt: 'Schedule check' }],
          }],
        },
      });
      const result = validateAutomationsContent(json);
      expect(result.valid).toBe(true);
    });
  });

  describe('deprecated event aliases', () => {
    it('should accept TodoStateChange as deprecated alias', () => {
      const config = JSON.stringify({
        automations: {
          TodoStateChange: [{
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      });
      const result = validateAutomationsContent(config);
      expect(result.valid).toBe(true);
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          path: 'automations.TodoStateChange',
          severity: 'warning',
          suggestion: expect.stringContaining('SessionStatusChange'),
        })
      );
    });

    it('should rewrite TodoStateChange to SessionStatusChange in schema transform', () => {
      const raw = {
        automations: {
          TodoStateChange: [{
            actions: [{ type: 'prompt', prompt: 'echo test' }],
          }],
        },
      };
      const result = AutomationsConfigSchema.safeParse(raw);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.automations['SessionStatusChange']).toBeDefined();
        expect(result.data.automations['TodoStateChange']).toBeUndefined();
      }
    });
  });

  describe('projectId', () => {
    const tempDirs: string[] = [];
    afterEach(() => {
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    /** A workspace with project "Alpha" and one automation whose `projectId` is given by `pick`. */
    function workspaceWithAutomation(pick: (project: { id: string; slug: string }) => string) {
      const root = mkdtempSync(join(tmpdir(), 'automations-project-'));
      tempDirs.push(root);
      const project = createProject(root, { name: 'Alpha' });
      writeFileSync(resolveAutomationsConfigPath(root), JSON.stringify({
        automations: {
          LabelAdd: [{ projectId: pick(project), actions: [{ type: 'prompt', prompt: 'Triage' }] }],
        },
      }));
      return { root, project };
    }

    it('keeps a trimmed project id and rejects an empty one', () => {
      const ok = AutomationsConfigSchema.safeParse({
        automations: { LabelAdd: [{ projectId: ' proj_1a2b3c4d ', actions: [{ type: 'prompt', prompt: 'x' }] }] },
      });
      expect(ok.success).toBe(true);
      if (ok.success) expect(ok.data.automations['LabelAdd']![0]!.projectId).toBe('proj_1a2b3c4d');

      const empty = validateAutomationsConfig({
        automations: { LabelAdd: [{ projectId: '  ', actions: [{ type: 'prompt', prompt: 'x' }] }] },
      });
      expect(empty.valid).toBe(false);
    });

    it('accepts the id of a project in the workspace', () => {
      const result = validateAutomations(workspaceWithAutomation(project => project.id).root);
      expect(result.valid).toBe(true);
      expect(result.warnings.filter(w => w.path.endsWith('.projectId'))).toEqual([]);
    });

    it('warns about a project that does not exist, and names the id when given the slug', () => {
      const unknown = validateAutomations(workspaceWithAutomation(() => 'proj_00000000').root);
      expect(unknown.valid).toBe(true);
      expect(unknown.warnings).toContainEqual(expect.objectContaining({
        path: 'automations.LabelAdd[0].projectId',
        severity: 'warning',
        suggestion: expect.stringContaining('proj_'),
      }));

      const { root, project } = workspaceWithAutomation(project => project.slug);
      const bySlug = validateAutomations(root);
      expect(bySlug.warnings).toContainEqual(expect.objectContaining({
        path: 'automations.LabelAdd[0].projectId',
        suggestion: expect.stringContaining(project.id),
      }));
    });
  });
});
