import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface WorkflowContext {
  github: {
    ref_type: 'tag' | 'branch';
    ref_name: string;
    event_name: 'push' | 'workflow_dispatch';
  };
  inputs: {
    dry_run?: boolean;
  };
}

type Token =
  | { type: 'ident'; value: string }
  | { type: 'string'; value: string }
  | { type: 'op'; value: '==' | '!=' | '&&' | '||' | '!' | '(' | ')' };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    const twoChar = expr.slice(i, i + 2);
    if (twoChar === '==' || twoChar === '!=' || twoChar === '&&' || twoChar === '||') {
      tokens.push({ type: 'op', value: twoChar });
      i += 2;
      continue;
    }

    if (ch === '!' || ch === '(' || ch === ')') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }

    if (ch === "'") {
      const end = expr.indexOf("'", i + 1);
      if (end === -1) {
        throw new Error(`Unterminated string literal in expression: ${expr}`);
      }
      tokens.push({ type: 'string', value: expr.slice(i + 1, end) });
      i = end + 1;
      continue;
    }

    if (/[A-Za-z0-9_.]/.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[A-Za-z0-9_.]/.test(expr[end]!)) {
        end++;
      }
      tokens.push({ type: 'ident', value: expr.slice(i, end) });
      i = end;
      continue;
    }

    throw new Error(`Unexpected character "${ch}" in expression: ${expr}`);
  }

  return tokens;
}

function resolveIdentifier(name: string, ctx: WorkflowContext): unknown {
  if (name === 'true') return true;
  if (name === 'false') return false;
  if (name === 'null') return null;

  const parts = name.split('.');
  let current: unknown = ctx;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !(part in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Evaluates a GitHub Actions `if:` boolean expression against a simulated workflow context.
 */
function evaluateGhaExpression(expr: string, ctx: WorkflowContext): boolean {
  const tokens = tokenize(expr);
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => {
    const token = tokens[pos];
    if (!token) {
      throw new Error(`Unexpected end of expression: ${expr}`);
    }
    pos++;
    return token;
  };

  function parseOr(): unknown {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek()?.value === '||') {
      consume();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  function parseAnd(): unknown {
    let left = parseEquality();
    while (peek()?.type === 'op' && peek()?.value === '&&') {
      consume();
      const right = parseEquality();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  function parseEquality(): unknown {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek()?.value === '==' || peek()?.value === '!=')) {
      const op = consume().value;
      const right = parseUnary();
      left = op === '==' ? left === right : left !== right;
    }
    return left;
  }

  function parseUnary(): unknown {
    if (peek()?.type === 'op' && peek()?.value === '!') {
      consume();
      return !parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): unknown {
    const token = consume();
    if (token.type === 'op' && token.value === '(') {
      const value = parseOr();
      const close = consume();
      if (close.type !== 'op' || close.value !== ')') {
        throw new Error(`Expected closing parenthesis in expression: ${expr}`);
      }
      return value;
    }
    if (token.type === 'string') {
      return token.value;
    }
    if (token.type === 'ident') {
      return resolveIdentifier(token.value, ctx);
    }
    throw new Error(`Unexpected token in expression: ${JSON.stringify(token)}`);
  }

  const result = Boolean(parseOr());
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing tokens in expression: ${expr}`);
  }
  return result;
}

/**
 * Extracts the `if:` condition string for a named step in `.github/workflows/release.yml`.
 */
function extractStepIfCondition(workflowYaml: string, stepName: string): string {
  const stepBlocks = workflowYaml.split(/\r?\n\s*-\s+(?=(?:if|name|uses|run):)/);
  const matchingBlock = stepBlocks.find((block) =>
    new RegExp(`(?:^|\\r?\\n)\\s*name:\\s*${escapeRegExp(stepName)}\\s*(?:\\r?\\n|$)`).test(block),
  );

  if (!matchingBlock) {
    throw new Error(`Step "${stepName}" not found in release workflow`);
  }

  const ifMatch = matchingBlock.match(/(?:^|\r?\n)\s*if:\s*(.+?)\s*(?:\r?\n|$)/);
  if (!ifMatch?.[1]) {
    throw new Error(`Step "${stepName}" does not define an "if:" condition`);
  }

  return ifMatch[1].trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractTopLevelSection(workflowYaml: string, key: string): string {
  const match = workflowYaml.match(
    new RegExp(`(?:^|\\r?\\n)${escapeRegExp(key)}:\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n[A-Za-z0-9_-]+:|$)`),
  );
  if (!match?.[1]) {
    throw new Error(`Top-level section "${key}" not found in release workflow`);
  }
  return match[1];
}

function extractJobSection(workflowYaml: string, jobName: string): string {
  const match = workflowYaml.match(
    new RegExp(`(?:^|\\r?\\n)  ${escapeRegExp(jobName)}:\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n  [A-Za-z0-9_-]+:|$)`),
  );
  if (!match?.[1]) {
    throw new Error(`Job "${jobName}" not found in release workflow`);
  }
  return match[1];
}

describe('SEC-11: release workflow publish conditions', () => {
  const workflowPath = resolve(import.meta.dirname, '../../.github/workflows/release.yml');
  const workflowYaml = readFileSync(workflowPath, 'utf8');

  const dryRunIf = extractStepIfCondition(workflowYaml, 'Dry-run npm publish');
  const npmPublishIf = extractStepIfCondition(workflowYaml, 'Publish to npm (OIDC Trusted Publishing)');
  const ghReleaseIf = extractStepIfCondition(workflowYaml, 'Create GitHub Release');

  const evaluateSteps = (ctx: WorkflowContext) => ({
    dryRun: evaluateGhaExpression(dryRunIf, ctx),
    npmPublish: evaluateGhaExpression(npmPublishIf, ctx),
    ghRelease: evaluateGhaExpression(ghReleaseIf, ctx),
  });

  it('runs npm publish and GitHub release (not dry-run) on tag push (v2.1.0)', () => {
    const result = evaluateSteps({
      github: { ref_type: 'tag', ref_name: 'v2.1.0', event_name: 'push' },
      inputs: {},
    });

    expect(result).toEqual({
      dryRun: false,
      npmPublish: true,
      ghRelease: true,
    });
  });

  it('runs only dry-run on workflow_dispatch tag (v2.1.0) with dry_run: true', () => {
    const result = evaluateSteps({
      github: { ref_type: 'tag', ref_name: 'v2.1.0', event_name: 'workflow_dispatch' },
      inputs: { dry_run: true },
    });

    expect(result).toEqual({
      dryRun: true,
      npmPublish: false,
      ghRelease: false,
    });
  });

  it('runs npm publish and GitHub release (not dry-run) on workflow_dispatch tag (v2.1.0) with dry_run: false', () => {
    const result = evaluateSteps({
      github: { ref_type: 'tag', ref_name: 'v2.1.0', event_name: 'workflow_dispatch' },
      inputs: { dry_run: false },
    });

    expect(result).toEqual({
      dryRun: false,
      npmPublish: true,
      ghRelease: true,
    });
  });

  it('runs only dry-run on workflow_dispatch branch (main) with dry_run: true', () => {
    const result = evaluateSteps({
      github: { ref_type: 'branch', ref_name: 'main', event_name: 'workflow_dispatch' },
      inputs: { dry_run: true },
    });

    expect(result).toEqual({
      dryRun: true,
      npmPublish: false,
      ghRelease: false,
    });
  });

  it('does not publish or create release on workflow_dispatch branch (main) even with dry_run: false', () => {
    const result = evaluateSteps({
      github: { ref_type: 'branch', ref_name: 'main', event_name: 'workflow_dispatch' },
      inputs: { dry_run: false },
    });

    expect(result).toEqual({
      dryRun: false,
      npmPublish: false,
      ghRelease: false,
    });
  });
});

describe('SEC-12: release workflow least-privilege & artifact promotion', () => {
  const workflowPath = resolve(import.meta.dirname, '../../.github/workflows/release.yml');
  const workflowYaml = readFileSync(workflowPath, 'utf8');

  it('sets top-level permissions to read-only contents: read', () => {
    const topPermissions = extractTopLevelSection(workflowYaml, 'permissions');
    expect(topPermissions).toMatch(/^\s*contents:\s*read\s*$/m);
    expect(topPermissions).not.toMatch(/contents:\s*write/);
    expect(topPermissions).not.toMatch(/id-token:\s*write/);
  });

  it('runs verify read-only, packs into dist-pack, and uploads npm-package artifact', () => {
    const verifyJob = extractJobSection(workflowYaml, 'verify');
    expect(verifyJob).not.toMatch(/permissions:/);
    expect(verifyJob).not.toMatch(/contents:\s*write/);
    expect(verifyJob).not.toMatch(/id-token:\s*write/);
    expect(verifyJob).toContain('mkdir -p dist-pack && npm pack --pack-destination dist-pack');
    expect(verifyJob).toContain('actions/upload-artifact@v4');
    expect(verifyJob).toMatch(/name:\s*npm-package/);
    expect(verifyJob).toMatch(/path:\s*dist-pack\/\*\.tgz/);
    expect(verifyJob).toMatch(/retention-days:\s*1/);
  });

  it('grants write permissions only to publish, downloads npm-package, pins npm@11, and publishes dist-pack/*.tgz without rebuilding', () => {
    const publishJob = extractJobSection(workflowYaml, 'publish');
    expect(publishJob).toMatch(/^\s*permissions:/m);
    expect(publishJob).toMatch(/contents:\s*write/);
    expect(publishJob).toMatch(/id-token:\s*write/);

    expect(publishJob).toContain('actions/download-artifact@v4');
    expect(publishJob).toMatch(/name:\s*npm-package/);
    expect(publishJob).toMatch(/path:\s*dist-pack/);

    expect(publishJob).not.toContain('actions/checkout');
    expect(publishJob).not.toContain('pnpm/action-setup');
    expect(publishJob).not.toContain('pnpm install');
    expect(publishJob).not.toContain('pnpm run build');
    expect(publishJob).not.toContain('npm@latest');

    expect(publishJob).toContain('npm install -g npm@11');
    expect(publishJob).toContain('npm publish dist-pack/*.tgz --dry-run --access public');
    expect(publishJob).toContain('npm publish dist-pack/*.tgz --access public');
    expect(publishJob).toContain('--repo "${{ github.repository }}"');
  });
});
