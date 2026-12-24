import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CACHE_SAVE_DELAY_MS, DashboardStore } from '../DashboardStore';
import { createPopulatedStore } from '../../__tests__/helpers/store-helpers';
import { makeProject, makeSession, makeToolCall, makeTurn } from '../../__tests__/fixtures/sessions';
import { digestTurns } from '../../parsers/sessionDigest';

vi.mock('fs');
vi.mock('child_process', () => ({ execSync: vi.fn() }));

type SettingsParserLike = {
  readClaudeMd(projectPath: string): string | null;
  readProjectSettings(projectPath: string): Record<string, unknown>;
  readLocalProjectSettings(projectPath: string): Record<string, unknown>;
  readGlobalSettings(claudeDir: string): Record<string, unknown>;
  readUserClaudeJson(homeDir: string): Record<string, unknown>;
  readProjectMcpJson(projectPath: string): Record<string, unknown>;
  readProjectCommands(projectPath: string): { name: string; content: string }[];
  readProjectPlans(projectPath: string): { fileName: string; name: string; description: string; content: string }[];
  readProjectMemory(claudeDir: string, projectId: string): {
    index: string | null;
    files: { fileName: string; name: string; description: string; type: string; content: string }[];
  };
};
type StoreWithSettingsParser = {
  settingsParser: SettingsParserLike;
};

describe('DashboardStore', () => {
  const NOW = new Date('2025-01-15T12:00:00Z').getTime();
  const DAY = 86_400_000;
  const HOUR = 3_600_000;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeStore() {
    const projectA = makeProject({ id: 'p1', name: 'Alpha', lastActive: NOW - HOUR, totalTokens: 15000, totalCostUsd: 1.2 });
    const projectB = makeProject({ id: 'p2', name: 'Beta', lastActive: NOW - 2 * DAY, isActive: true, totalTokens: 8000, totalCostUsd: 0.8 });

    const s1 = makeSession({
      id: 's1',
      projectId: 'p1',
      startTime: NOW - HOUR,
      totalTokens: 5000,
      costUsd: 0.2,
      isActiveSession: true,
      promptCount: 1,
      toolCallCount: 2,
      filesModified: ['/app/index.ts', '/app/new.ts'],
      filesCreated: ['/app/new.ts'],
      turns: [
        makeTurn({ id: 't1', role: 'user', content: 'Fix bug in parser', timestamp: NOW - HOUR }),
        makeTurn({ id: 't2', role: 'assistant', content: '', timestamp: NOW - HOUR + 1000, toolCalls: [
          makeToolCall({ id: 'tc1', name: 'Edit', input: { file_path: '/app/index.ts' } }),
          makeToolCall({ id: 'tc2', name: 'mcp__github__search', input: { query: 'issue' }, mcpServer: 'github' }),
        ] }),
      ],
      activityRatio: 80,
      durationMs: 600000,
      subagentCostUsd: 0.3,
    });
    const s2 = makeSession({
      id: 's2',
      projectId: 'p1',
      startTime: NOW - 3 * DAY,
      totalTokens: 3000,
      costUsd: 0.1,
      promptCount: 2,
      toolCallCount: 1,
      turns: [makeTurn({ role: 'user', content: 'Explain architecture', timestamp: NOW - 3 * DAY })],
      durationMs: 300000,
      activityRatio: 50,
    });
    const s3 = makeSession({
      id: 's3',
      projectId: 'p2',
      startTime: NOW - 8 * DAY,
      totalTokens: 9000,
      costUsd: 0.5,
      promptCount: 1,
      toolCallCount: 0,
      turns: [makeTurn({ role: 'user', content: 'Write tests', timestamp: NOW - 8 * DAY })],
      filesModified: ['/beta/file.ts'],
    });
    const subagent = makeSession({
      id: 'sub-1',
      projectId: 'p1',
      parentSessionId: 's1',
      turns: [makeTurn({ role: 'assistant', toolCalls: [makeToolCall({ name: 'mcp__github__search', mcpServer: 'github' })] })],
    });

    return createPopulatedStore([projectA, projectB], { p1: [s1, s2], p2: [s3] }, { p1: [subagent] });
  }

  it('computes analytics from session digests alone', () => {
    const store = new DashboardStore('/claude');
    const turns = [
      makeTurn({ role: 'user', content: 'Fix the login bug', timestamp: NOW - HOUR }),
      makeTurn({ role: 'assistant', timestamp: NOW - HOUR + 1, toolCalls: [makeToolCall({ name: 'Edit' })] }),
    ];
    const session = makeSession({ id: 'd1', projectId: 'p1', startTime: NOW - HOUR, turns: [], digest: digestTurns(turns) });
    (store as any).projects.set('p1', makeProject({ id: 'p1', name: 'Alpha' }));
    (store as any).sessions.set('p1', [session]);

    expect(store.getToolUsageStats()).toEqual([expect.objectContaining({ tool: 'Edit', count: 1 })]);
    expect(store.searchPrompts('login')).toHaveLength(1);
    expect(store.getPromptPatterns().find(p => p.category === 'Fix/Bug')?.count).toBe(1);
    expect(store.getProjectStats('p1').recentToolCalls[0]).toMatchObject({ tool: 'Edit', sessionId: 'd1' });
  });

  it('returns sorted projects and direct lookups', () => {
    const store = makeStore();
    expect(store.getProjects().map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(store.getProject('p1')?.name).toBe('Alpha');
    expect(store.getSessions('p1')).toHaveLength(2);
    expect(store.getSubagentSessions('p1')).toHaveLength(1);
  });

  it('computes stats, time series, and monthly usage', () => {
    const store = makeStore();
    const stats = store.getStats();
    const usage = store.getUsageOverTime(7);
    const monthly = store.getMonthlyUsage();

    expect(stats.totalProjects).toBe(2);
    expect(stats.activeSessionCount).toBe(1);
    expect(stats.tokensTodayTotal).toBe(5000);
    expect(stats.tokensWeekTotal).toBe(8000);
    expect(stats.costTodayUsd).toBeCloseTo(0.5);
    expect(stats.costWeekUsd).toBeCloseTo(0.6);
    expect(usage).toHaveLength(7);
    expect(usage[6].tokens).toBe(5000);
    expect(usage[6].costUsd).toBeCloseTo(0.5);
    expect(monthly).toEqual({ tokens: 17000, costUsd: 1.1 });
  });

  it('computes aggregate analytics and search results', () => {
    const store = makeStore();

    expect(store.getUsageByProject()[0].id).toBe('p1');
    expect(store.getHeatmapData()).toHaveLength(168);
    expect(store.searchPrompts('BUG')).toHaveLength(1);
    expect(store.getPromptPatterns().find((x) => x.category === 'Fix/Bug')?.count).toBe(1);
    expect(store.getAllPrompts()).toHaveLength(3);
    expect(store.getToolUsageStats()[0]).toMatchObject({ tool: 'Edit', count: 1 });
    expect(store.getHotFiles(5)[0]).toMatchObject({ file: 'index.ts', editCount: 1 });
  });

  it('computes cost, streak, efficiency, recap, recent changes, project stats, files, and productivity', () => {
    const store = makeStore();
    const projected = store.getProjectedCost();
    const streak = store.getStreak();
    const efficiency = store.getEfficiencyStats();
    const recap = store.getWeeklyRecap();
    const changes = store.getRecentFileChanges();
    const projectStats = store.getProjectStats('p1');
    const files = store.getProjectFiles('p1');
    const productivity = store.getProductivityByHour();

    expect(projected.currentMonthCost).toBeCloseTo(1.1);
    expect(streak.totalActiveDays).toBe(3);
    expect(efficiency.avgToolCallsPerSession).toBeCloseTo(1.0);
    expect(recap.sessions).toBe(2);
    expect(recap.costUsd).toBeCloseTo(0.6);
    expect(recap.topProject).toBe('Alpha');
    expect(changes[0]?.type).toBe('modified');
    expect(projectStats.toolUsage[0].tool).toBe('Edit');
    expect(projectStats.recentToolCalls[0].tool).toBe('Edit');
    expect(projectStats.weeklyStats.costUsd).toBeCloseTo(0.6);
    expect(files[0]).toMatchObject({ fullPath: '/app/index.ts', type: 'modified' });
    expect(productivity).toHaveLength(24);
  });

  it('merges config sources, memory, hooks, and MCP tool counts', () => {
    const store = makeStore();
    const settingsParser = (store as unknown as StoreWithSettingsParser).settingsParser;
    vi.spyOn(settingsParser, 'readClaudeMd').mockReturnValue('# Rules');
    vi.spyOn(settingsParser, 'readProjectSettings').mockReturnValue({
      mcpServers: { github: { command: 'from-project' } },
      project: true,
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo project-stop' }] }],
        PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'echo post-tool' }, { type: 'command', command: 'node', args: ['lint.js', '--fix'] }] }],
      },
    });
    vi.spyOn(settingsParser, 'readGlobalSettings').mockReturnValue({
      mcpServers: { github: { command: 'from-global' }, local: { type: 'stdio' } },
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo global-stop' }, { type: 'command', command: 'echo project-stop' }] }],
        PreCompact: [null, { matcher: '', hooks: [{ type: 'http', url: 'http://localhost/hook' }, { type: 'prompt', prompt: 'Check it' }, { type: 'mcp_tool', server: 'memory', tool: 'save' }] }],
        PreToolUse: 'skip-me' as unknown as unknown[],
      },
    });
    vi.spyOn(settingsParser, 'readLocalProjectSettings').mockReturnValue({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo local' }] }] },
    });
    vi.spyOn(settingsParser, 'readUserClaudeJson').mockReturnValue({ mcpServers: { user: { url: 'http://localhost' } } });
    vi.spyOn(settingsParser, 'readProjectMcpJson').mockReturnValue({ mcpServers: { github: { command: 'from-mcp-json' } } });
    vi.spyOn(settingsParser, 'readProjectCommands').mockReturnValue([{ name: 'deploy', content: 'Deploy it' }]);
    vi.spyOn(settingsParser, 'readProjectPlans').mockReturnValue([{ fileName: 'PLAN.md', name: 'Execution Plan', description: 'Current roadmap', content: '# Plan' }]);
    vi.spyOn(settingsParser, 'readProjectMemory').mockReturnValue({
      index: '# Memory',
      files: [{ fileName: 'prefs.md', name: 'prefs', description: 'Saved preferences', type: 'user', content: 'Use tests first.' }],
    });

    const config = store.getProjectConfig('p1');

    expect(config.claudeMd).toBe('# Rules');
    expect(config.projectSettings).toMatchObject({ project: true });
    expect(config.mcpServers.github.command).toBe('from-mcp-json');
    expect(config.mcpServers.github.toolCallCount).toBe(2);
    expect(config.commands).toEqual([{ name: 'deploy', content: 'Deploy it' }]);
    expect(config.plans).toEqual([{ fileName: 'PLAN.md', name: 'Execution Plan', description: 'Current roadmap', content: '# Plan' }]);
    expect(config.memory).toEqual({
      index: '# Memory',
      files: [{ fileName: 'prefs.md', name: 'prefs', description: 'Saved preferences', type: 'user', content: 'Use tests first.' }],
    });
    expect(config.hooks).toEqual([
      { event: 'Stop', command: 'echo global-stop', personal: true },
      { event: 'Stop', command: 'echo project-stop', personal: false },
      { event: 'PreCompact', command: 'http://localhost/hook', personal: true },
      { event: 'PreCompact', command: 'Check it', personal: true },
      { event: 'PreCompact', command: 'memory/save', personal: true },
      { event: 'PostToolUse', matcher: 'Edit|Write', command: 'echo post-tool', personal: false },
      { event: 'PostToolUse', matcher: 'Edit|Write', command: 'node lint.js --fix', personal: false },
      { event: 'SessionStart', command: 'echo local', personal: true },
    ]);
  });

  it('returns todo snapshots using the latest TodoWrite state per session', () => {
    const project = makeProject({ id: 'todos', name: 'Todos', lastActive: NOW });
    const todoSession = makeSession({
      id: 'todo-session',
      projectId: 'todos',
      startTime: NOW - HOUR,
      sessionSummary: 'Prepare release',
      turns: [
        makeTurn({
          role: 'assistant',
          timestamp: NOW - HOUR + 1000,
          toolCalls: [
            makeToolCall({
              name: 'TodoWrite',
              input: { todos: [{ content: 'Draft notes', status: 'pending' }] },
            }),
          ],
        }),
        makeTurn({
          role: 'assistant',
          timestamp: NOW - HOUR + 3000,
          toolCalls: [
            makeToolCall({
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Draft notes', status: 'completed' },
                  { content: 'Tag release' },
                ],
              },
            }),
          ],
        }),
      ],
    });
    const olderTodoSession = makeSession({
      id: 'older-todo-session',
      projectId: 'todos',
      startTime: NOW - 2 * HOUR,
      sessionSummary: 'Older todos',
      turns: [
        makeTurn({
          role: 'assistant',
          timestamp: NOW - 2 * HOUR + 1000,
          toolCalls: [
            makeToolCall({
              name: 'TodoWrite',
              input: { todos: [{ content: 'Backfill docs', status: 'in_progress' }] },
            }),
          ],
        }),
      ],
    });
    const ignoredSession = makeSession({
      id: 'ignored',
      projectId: 'todos',
      turns: [makeTurn({ role: 'assistant', toolCalls: [makeToolCall({ name: 'Read' })] })],
    });
    const store = createPopulatedStore([project], { todos: [todoSession, olderTodoSession, ignoredSession] });

    expect(store.getProjectTodos('todos')).toEqual([
      {
        sessionId: 'todo-session',
        sessionDate: NOW - HOUR,
        sessionSummary: 'Prepare release',
        todos: [
          { content: 'Draft notes', status: 'completed' },
          { content: 'Tag release', status: 'pending' },
        ],
        timestamp: NOW - HOUR + 3000,
      },
      {
        sessionId: 'older-todo-session',
        sessionDate: NOW - 2 * HOUR,
        sessionSummary: 'Older todos',
        todos: [{ content: 'Backfill docs', status: 'in_progress' }],
        timestamp: NOW - 2 * HOUR + 1000,
      },
    ]);
  });

  it('parses Claude co-authored commits and handles missing git data', () => {
    const project = makeProject({ id: 'git-project', path: '/repo/git-project' });
    const store = createPopulatedStore([project], { 'git-project': [] });
    vi.mocked(execSync).mockReturnValue([
      'abcdef1234567890|Alice|1736940000|feat: add tests',
      ' 2 files changed, 10 insertions(+)',
      '1122334455667788|Bob|1736936400|fix: handle pipes | safely',
    ].join('\n') as ReturnType<typeof execSync>);

    expect(store.getClaudeCommits('missing')).toEqual([]);
    expect(store.getClaudeCommits('git-project')).toEqual([
      {
        hash: 'abcdef1234567890',
        shortHash: 'abcdef12',
        author: 'Alice',
        date: 1736940000 * 1000,
        subject: 'feat: add tests',
        filesChanged: 2,
      },
      {
        hash: '1122334455667788',
        shortHash: '11223344',
        author: 'Bob',
        date: 1736936400 * 1000,
        subject: 'fix: handle pipes | safely',
        filesChanged: 0,
      },
    ]);
    expect(execSync).toHaveBeenCalledWith(
      'git log --all --grep="Co-Authored-By:.*Claude" --format="%H|%an|%at|%s" --shortstat -100',
      expect.objectContaining({ cwd: '/repo/git-project', encoding: 'utf-8', timeout: 5000 }),
    );

    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('git unavailable');
    });
    expect(store.getClaudeCommits('git-project')).toEqual([]);
  });

  it('handles live events and debounced updates', async () => {
    const store = makeStore();
    const updated = vi.fn();
    const live = vi.fn();
    store.on('updated', updated);
    store.on('liveEvent', live);

    store.handleLiveEvent({ type: 'session_stop', sessionId: 's1', timestamp: NOW });

    expect(live).toHaveBeenCalledOnce();
    expect(store.getSessions('p1')[0].isActiveSession).toBe(false);
    vi.advanceTimersByTime(250);
    expect(updated).toHaveBeenCalledOnce();
  });

  it('covers empty-state getters and prompt categorization branches', () => {
    const emptyStore = createPopulatedStore([], {});
    expect(emptyStore.getProjectConfig('missing')).toEqual({ claudeMd: null, mcpServers: {}, projectSettings: {}, commands: [], plans: [], memory: { index: null, files: [] }, hooks: [] });
    expect(emptyStore.getMonthlyTokens()).toBe(0);
    expect(emptyStore.getToolUsageStats()).toEqual([]);
    expect(emptyStore.getStreak()).toEqual({ currentStreak: 0, longestStreak: 0, totalActiveDays: 0 });

    const richProject = makeProject({ id: 'p3', name: 'Gamma', lastActive: NOW });
    const richSession = makeSession({
      id: 'branch-session',
      projectId: 'p3',
      promptCount: 5,
      toolCallCount: 0,
      totalTokens: 100,
      costUsd: 0.01,
      filesModified: [],
      turns: [
        makeTurn({ role: 'user', content: 'Refactor this module', timestamp: NOW }),
        makeTurn({ role: 'user', content: 'Add a new feature', timestamp: NOW - 1 }),
        makeTurn({ role: 'user', content: 'Write coverage tests', timestamp: NOW - 2 }),
        makeTurn({ role: 'user', content: 'Brainstorm roadmap', timestamp: NOW - 3 }),
      ],
    });
    const richStore = createPopulatedStore([richProject], { p3: [richSession] });

    expect(richStore.searchPrompts('   ')).toEqual([]);
    expect(richStore.getPromptPatterns().find((x) => x.category === 'Refactor')?.count).toBe(1);
    expect(richStore.getPromptPatterns().find((x) => x.category === 'Feature')?.count).toBe(1);
    expect(richStore.getPromptPatterns().find((x) => x.category === 'Test')?.count).toBe(1);
    expect(richStore.getPromptPatterns().find((x) => x.category === 'Other')?.count).toBe(1);
    expect(richStore.getProjectStats('p3').promptPatterns.find((x) => x.category === 'Feature')?.count).toBe(1);
    expect(richStore.getProjectStats('p3').promptPatterns.find((x) => x.category === 'Test')?.count).toBe(1);
  });

  it('covers file aggregation, productivity defaults, and no-op live/file updates', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const project = makeProject({ id: 'p4', name: 'Delta', lastActive: NOW });
    const repeated = makeSession({
      id: 'repeat-1',
      projectId: 'p4',
      startTime: NOW - 2 * HOUR,
      filesModified: ['/repo/file.ts'],
      filesCreated: ['/repo/file.ts'],
      toolCallCount: 4,
      totalTokens: 200,
      promptCount: 1,
      turns: [],
    });
    const repeatedAgain = makeSession({
      id: 'repeat-2',
      projectId: 'p4',
      startTime: NOW - HOUR,
      filesModified: ['/repo/file.ts'],
      filesCreated: [],
      toolCallCount: 0,
      totalTokens: 100,
      promptCount: 1,
      turns: [],
    });
    const zeroTime = makeSession({
      id: 'zero-time',
      projectId: 'p4',
      startTime: 0,
      endTime: null,
      durationMs: null,
      totalTokens: 0,
      promptCount: 0,
      toolCallCount: 0,
      filesModified: [],
      turns: [],
    });
    const store = createPopulatedStore([project], { p4: [repeated, repeatedAgain, zeroTime] });
    const updated = vi.fn();
    store.on('updated', updated);

    store.handleLiveEvent({ type: 'notification', timestamp: NOW });
    await store.onFileChanged('/outside/file.jsonl');
    vi.advanceTimersByTime(250);

    expect(store.getHotFiles(5)[0].editCount).toBe(2);
    expect(store.getProjectFiles('p4')[0]).toMatchObject({ type: 'both', editCount: 2, lastTouched: NOW - HOUR });
    expect(store.getProductivityByHour().find((entry) => entry.sessionCount === 0)?.avgToolCalls).toBe(0);
    expect(updated).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it('loads projects from disk, uses cache, and handles pid/subagent helpers', async () => {
    const store = new DashboardStore('/claude', '/cache');
    const parseFile = vi.spyOn((store as any).sessionParser, 'parseFile');
    parseFile.mockImplementation((...args: unknown[]) => {
      const [filePath, projectId] = args as [string, string];
      if (filePath.includes('subagents')) {
        return makeSession({
          id: 'subagent',
          projectId,
          costUsd: 0.3,
          startTime: NOW - 5000,
          turns: [makeTurn({ role: 'assistant', toolCalls: [makeToolCall({ name: 'Read' })] })],
        });
      }
      return makeSession({
        id: 'main-session',
        projectId,
        cwd: '/workspace/demo',
        isActiveSession: false,
        startTime: NOW - 1000,
        endTime: NOW - 500,
        totalTokens: 321,
        costUsd: 0.2,
        promptCount: 1,
        toolCallCount: 1,
        filesModified: ['/workspace/demo/file.ts'],
        turns: [makeTurn({ role: 'assistant', timestamp: NOW - 500, toolCalls: [makeToolCall({ name: 'Read' })] })],
      });
    });

    vi.mocked(fs.existsSync).mockImplementation((target) => {
      const value = String(target);
      return value === '/claude/projects'
        || value === '/claude/projects/demo'
        || value === '/claude/sessions'
        || value === '/cache/project-cache.json'
        || value === '/workspace/demo';
    });
    vi.mocked(fs.readdirSync).mockImplementation((target, options?: unknown) => {
      const value = String(target);
      if (value === '/claude/projects') {
        if (options && typeof options === 'object' && 'withFileTypes' in (options as Record<string, unknown>)) {
          return [{ name: 'demo', isDirectory: () => true }] as unknown as ReturnType<typeof fs.readdirSync>;
        }
        return ['demo'] as unknown as ReturnType<typeof fs.readdirSync>;
      }
      if (value === '/claude/projects/demo') {
        // Subagents live in a folder named after their parent session; memory/ has none.
        if (options && typeof options === 'object' && 'withFileTypes' in (options as Record<string, unknown>)) {
          return [
            { name: 'session.jsonl', isDirectory: () => false },
            { name: 'main-session', isDirectory: () => true },
            { name: 'memory', isDirectory: () => true },
          ] as unknown as ReturnType<typeof fs.readdirSync>;
        }
        return ['session.jsonl', 'notes.txt'] as unknown as ReturnType<typeof fs.readdirSync>;
      }
      if (value === '/claude/projects/demo/main-session/subagents') {
        return ['agent-child.jsonl', 'agent-child.meta.json'] as unknown as ReturnType<typeof fs.readdirSync>;
      }
      if (value === '/claude/projects/demo/memory/subagents') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      if (value === '/claude/sessions') {
        return ['alive.json', 'dead.json', 'bad.json'] as unknown as ReturnType<typeof fs.readdirSync>;
      }
      if (value === '/workspace/demo') {
        return ['package.json', 'tsconfig.json', 'pyproject.toml'] as unknown as ReturnType<typeof fs.readdirSync>;
      }
      return [] as unknown as ReturnType<typeof fs.readdirSync>;
    });
    vi.mocked(fs.statSync).mockImplementation((target) => {
      const value = String(target);
      if (value.endsWith('session.jsonl')) {
        return { mtimeMs: NOW - 2000 } as fs.Stats;
      }
      return { mtimeMs: NOW } as fs.Stats;
    });
    vi.mocked(fs.readFileSync).mockImplementation((target) => {
      const value = String(target);
      if (value === '/cache/project-cache.json') {
        return JSON.stringify({ version: 1, entries: {} }) as ReturnType<typeof fs.readFileSync>;
      }
      if (value.endsWith('/alive.json')) {
        return JSON.stringify({ pid: 100, sessionId: 'main-session' }) as ReturnType<typeof fs.readFileSync>;
      }
      if (value.endsWith('/dead.json')) {
        return JSON.stringify({ pid: 200, sessionId: 'dead-session' }) as ReturnType<typeof fs.readFileSync>;
      }
      if (value.endsWith('/bad.json')) {
        return '{bad' as ReturnType<typeof fs.readFileSync>;
      }
      return '' as ReturnType<typeof fs.readFileSync>;
    });
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 200) {
        throw new Error('dead');
      }
    }) as typeof process.kill);

    await store.initialize();

    expect(store.getProject('demo')).toMatchObject({
      name: 'demo',
      path: '/workspace/demo',
      isActive: true,
      totalCostUsd: 0.5,
      techStack: ['Node.js', 'TypeScript', 'Python'],
    });
    expect(store.getSessions('demo')[0].isActiveSession).toBe(true);
    expect(store.getSessions('demo')[0].subagentCostUsd).toBe(0.3);
    expect(store.getSubagentSessions('demo')).toHaveLength(1);
    expect(store.getSubagentSessions('demo')[0].parentSessionId).toBe('main-session');
    // Claude Code owns the session files; a dead session's file is left for it to clear.
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CACHE_SAVE_DELAY_MS);
    expect(fs.promises.mkdir).toHaveBeenCalledWith('/cache', { recursive: true });
    expect(fs.promises.writeFile).toHaveBeenCalled();

    parseFile.mockClear();
    vi.mocked(fs.readFileSync).mockImplementation((target) => {
      const value = String(target);
      if (value === '/cache/project-cache.json') {
        return JSON.stringify({
          version: 3,
          entries: {
            demo: {
              project: makeProject({ id: 'demo', name: 'demo', path: '/workspace/demo', isActive: false }),
              files: { 'session.jsonl': { mtimeMs: NOW - 2000, session: makeSession({ id: 'cached-session', projectId: 'demo', isActiveSession: false, turns: [] }) } },
              subagentFiles: { [path.join('main-session', 'subagents', 'agent-child.jsonl')]: { mtimeMs: NOW, session: makeSession({ id: 'cached-child', projectId: 'demo', turns: [] }) } },
            },
          },
        }) as ReturnType<typeof fs.readFileSync>;
      }
      if (value.endsWith('/alive.json')) {
        return JSON.stringify({ pid: 100, sessionId: 'cached-session' }) as ReturnType<typeof fs.readFileSync>;
      }
      if (value.endsWith('/dead.json')) {
        return JSON.stringify({ pid: 200, sessionId: 'dead-session' }) as ReturnType<typeof fs.readFileSync>;
      }
      if (value.endsWith('/bad.json')) {
        return '{bad' as ReturnType<typeof fs.readFileSync>;
      }
      return '' as ReturnType<typeof fs.readFileSync>;
    });

    await store.refresh();

    expect(parseFile).not.toHaveBeenCalled();
    expect(store.getSessions('demo')[0].id).toBe('cached-session');
    expect(store.getSessions('demo')[0].isActiveSession).toBe(true);
  });

  describe('file baselines', () => {
    const storeWith = (overrides: Parameters<typeof makeSession>[0]) => {
      const store = new DashboardStore('/claude');
      (store as any).sessions.set('p1', [makeSession({ id: 's1', projectId: 'p1', endTime: 42, ...overrides })]);
      return store;
    };

    it("finds the backup of a file the session edited, with the session's end time", () => {
      vi.mocked(fs.existsSync).mockImplementation(p => String(p).startsWith(path.join('/claude', 'file-history', 's1')));
      const store = storeWith({ filesModified: ['/repo/a.ts'], filesCreated: [] });

      expect(store.getFileBaseline('p1', 's1', '/repo/a.ts')).toEqual({
        baseline: { kind: 'backup', sessionId: 's1', backupName: expect.stringMatching(/^[0-9a-f]{16}@v1$/) },
        endTime: 42,
      });
    });

    it('starts a created file from nothing, and has no baseline for anything else', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const store = storeWith({ filesModified: ['/repo/new.ts', '/repo/old.ts'], filesCreated: ['/repo/new.ts'] });

      expect(store.getFileBaseline('p1', 's1', '/repo/new.ts')).toEqual({ baseline: { kind: 'created' }, endTime: 42 });
      expect(store.getFileBaseline('p1', 's1', '/repo/old.ts')).toBeNull();     // history gone
      expect(store.getFileBaseline('p1', 's1', '/repo/other.ts')).toBeNull();   // never edited
      expect(store.getFileBaseline('p1', 'missing', '/repo/new.ts')).toBeNull();
    });
  });

  describe('live sessions', () => {
    const storeWith = (projects: Record<string, string[]>) => {
      const store = new DashboardStore('/claude');
      for (const [projectId, ids] of Object.entries(projects)) {
        store['projects'].set(projectId, makeProject({ id: projectId, isActive: false }));
        (store as any).sessions.set(projectId, ids.map(id => makeSession({ id, projectId, isActiveSession: false, turns: [] })));
      }
      return store;
    };
    const reports = (store: DashboardStore, sessions: Record<string, { status: 'busy' | 'waiting' | 'idle' | null; waitingFor?: string }>, available = true) =>
      vi.spyOn((store as any).liveSessions, 'read').mockReturnValue({
        available,
        sessions: new Map(Object.entries(sessions).map(([id, s]) => [id, { status: s.status, waitingFor: s.waitingFor ?? null }])),
      });

    it("marks what each session is doing, and a project by its most pressing session", () => {
      const store = storeWith({ p1: ['a', 'b', 'c'], p2: ['d'] });
      reports(store, { a: { status: 'idle' }, b: { status: 'waiting', waitingFor: 'permission prompt' }, d: { status: 'busy' } });
      const updated = vi.fn();
      store.on('updated', updated);

      expect(store.refreshLiveSessions()).toBe(true);

      expect(store.getSessions('p1').map(s => [s.id, s.isActiveSession, s.liveStatus ?? null, s.waitingFor ?? null])).toEqual([
        ['a', true, 'idle', null],
        ['b', true, 'waiting', 'permission prompt'],
        ['c', false, null, null],
      ]);
      expect(store.getProject('p1')).toMatchObject({ isActive: true, liveStatus: 'waiting' });
      expect(store.getProject('p2')).toMatchObject({ isActive: true, liveStatus: 'busy' });
      vi.runAllTimers();
      expect(updated).toHaveBeenCalledOnce();
    });

    it('stays quiet when nothing changed, and reports when there are no session files', () => {
      const store = storeWith({ p1: ['a'] });
      const read = reports(store, { a: { status: 'busy' } });
      store.refreshLiveSessions();
      vi.runAllTimers();
      const updated = vi.fn();
      store.on('updated', updated);

      store.refreshLiveSessions();
      vi.runAllTimers();
      expect(updated).not.toHaveBeenCalled();

      read.mockReturnValue({ available: false, sessions: new Map() });
      expect(store.refreshLiveSessions()).toBe(false);
    });

    it('keeps a session open when its turn ends, if Claude Code still lists it', () => {
      const store = storeWith({ p1: ['a'] });
      reports(store, { a: { status: 'idle' } });

      store.handleLiveEvent({ type: 'session_stop', sessionId: 'a', timestamp: 1 });

      expect(store.getSessions('p1')[0]).toMatchObject({ isActiveSession: true, liveStatus: 'idle' });
    });
  });

  describe('turns on demand', () => {
    const FILE = '/claude/projects/p1/s1.jsonl';
    const storeWith = (session = makeSession({ id: 's1', projectId: 'p1', turns: [], sourceFile: FILE })) => {
      const store = new DashboardStore('/claude');
      (store as any).sessions.set('p1', [session]);
      return store;
    };

    it('keeps no turns in memory after loading a project', async () => {
      const store = new DashboardStore('/claude');
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readdirSync).mockReturnValue(['s1.jsonl'] as unknown as ReturnType<typeof fs.readdirSync>);
      vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1, size: 10 } as fs.Stats);
      vi.spyOn((store as any).sessionParser, 'parseFile').mockReturnValue(makeSession({ id: 's1', turns: [makeTurn()] }));

      await (store as any).loadProject('p1', '/claude/projects/p1', { sessions: new Map(), available: true });

      const [session] = store.getSessions('p1');
      expect(session.turns).toEqual([]);
      expect(session.digest.userTurns).toHaveLength(1);
    });

    it('parses a session once, then serves it from memory', () => {
      const store = storeWith();
      const parseFile = vi.spyOn((store as any).sessionParser, 'parseFile')
        .mockReturnValue(makeSession({ turns: [makeTurn({ id: 'loaded' })] }));

      expect(store.getSessionTurns('p1', 's1').map(t => t.id)).toEqual(['loaded']);
      store.getSessionTurns('p1', 's1');
      expect(parseFile).toHaveBeenCalledTimes(1);
    });

    it('re-reads a session after its file changes', async () => {
      const store = storeWith();
      vi.mocked(fs.readdirSync).mockReturnValue(['s1.jsonl'] as unknown as ReturnType<typeof fs.readdirSync>);
      vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1, size: 10 } as fs.Stats);
      const parseFile = vi.spyOn((store as any).sessionParser, 'parseFile')
        .mockReturnValue(makeSession({ id: 's1', sourceFile: FILE, turns: [makeTurn()] }));

      store.getSessionTurns('p1', 's1');
      await store.onFileChanged(FILE);
      parseFile.mockClear();
      store.getSessionTurns('p1', 's1');
      expect(parseFile).toHaveBeenCalledTimes(1);
    });

    it('returns no turns when the session or its file is gone', () => {
      const store = storeWith();
      vi.spyOn((store as any).sessionParser, 'parseFile').mockReturnValue(null);

      expect(store.getSessionTurns('p1', 's1')).toEqual([]);
      expect(store.getSessionTurns('p1', 'unknown')).toEqual([]);
    });

    it('finds subagent sessions too', () => {
      const store = new DashboardStore('/claude');
      (store as any).subagentSessions.set('p1', [makeSession({ id: 'sub1', turns: [], sourceFile: '/claude/projects/p1/subagents/sub1.jsonl' })]);
      vi.spyOn((store as any).sessionParser, 'parseFile').mockReturnValue(makeSession({ turns: [makeTurn({ id: 'child' })] }));

      expect(store.getSessionTurns('p1', 'sub1').map(t => t.id)).toEqual(['child']);
    });
  });

  describe('cache', () => {
    it('re-parses only the session file that changed', async () => {
      const store = new DashboardStore('/claude');
      const mtimes: Record<string, number> = { 'a.jsonl': 1, 'b.jsonl': 1 };
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readdirSync).mockImplementation(() => Object.keys(mtimes) as unknown as ReturnType<typeof fs.readdirSync>);
      vi.mocked(fs.statSync).mockImplementation(p => ({ mtimeMs: mtimes[path.basename(String(p))], size: 10 }) as fs.Stats);
      const parseFile = vi.spyOn((store as any).sessionParser, 'parseFile')
        .mockImplementation((file: unknown) => makeSession({ id: path.basename(String(file), '.jsonl') }));
      const live = { sessions: new Map(), available: true };

      await (store as any).loadProject('p1', '/claude/projects/p1', live);
      mtimes['b.jsonl'] = 2;
      await (store as any).loadProject('p1', '/claude/projects/p1', live);

      expect(parseFile).toHaveBeenCalledTimes(3);
      expect(parseFile).toHaveBeenLastCalledWith('/claude/projects/p1/b.jsonl', 'p1');
      expect(store.getSessions('p1').map(s => s.id).sort()).toEqual(['a', 'b']);
    });

    it('does not double-count subagent cost when a cached session is reused', async () => {
      const store = new DashboardStore('/claude');
      vi.mocked(fs.readdirSync).mockImplementation(((p: unknown, options?: unknown) => {
        if (String(p).endsWith('/main/subagents')) { return ['agent-child.jsonl']; }
        if (options) { return [{ name: 'main', isDirectory: () => true }]; }
        return ['main.jsonl'];
      }) as unknown as typeof fs.readdirSync);
      vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1, size: 10 } as fs.Stats);
      vi.mocked(fs.readFileSync).mockReturnValue('' as ReturnType<typeof fs.readFileSync>);
      vi.spyOn((store as any).sessionParser, 'parseFile').mockImplementation((file: unknown) =>
        String(file).endsWith('agent-child.jsonl') ? makeSession({ id: 'agent-child', costUsd: 0.3 }) : makeSession({ id: 'main', costUsd: 1 }));
      const live = { sessions: new Map(), available: true };

      await (store as any).loadProject('p1', '/claude/projects/p1', live);
      await (store as any).loadProject('p1', '/claude/projects/p1', live);

      expect(store.getSessions('p1')[0].subagentCostUsd).toBe(0.3);
    });

    it('re-parses a session that was still active when cached, so it can finish', async () => {
      const store = new DashboardStore('/claude');
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readdirSync).mockReturnValue(['a.jsonl'] as unknown as ReturnType<typeof fs.readdirSync>);
      vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1, size: 10 } as fs.Stats);
      vi.spyOn((store as any).sessionParser, 'parseFile')
        .mockReturnValueOnce(makeSession({ id: 'a', isActiveSession: true, endTime: null, durationMs: null }))
        .mockReturnValueOnce(makeSession({ id: 'a', isActiveSession: false, endTime: 5, durationMs: 60_000 }));
      const live = { sessions: new Map(), available: false };

      await (store as any).loadProject('p1', '/claude/projects/p1', live);
      await (store as any).loadProject('p1', '/claude/projects/p1', live);

      expect(store.getSessions('p1')[0]).toMatchObject({ isActiveSession: false, endTime: 5, durationMs: 60_000 });
    });

    it('drops cached turns when a reload re-parses the file, even without a watcher event', async () => {
      const store = new DashboardStore('/claude');
      let mtime = 1;
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readdirSync).mockReturnValue(['s1.jsonl'] as unknown as ReturnType<typeof fs.readdirSync>);
      vi.mocked(fs.statSync).mockImplementation(() => ({ mtimeMs: mtime, size: 10 }) as fs.Stats);
      vi.spyOn((store as any).sessionParser, 'parseFile').mockImplementation(() =>
        makeSession({ id: 's1', sourceFile: '/claude/projects/p1/s1.jsonl', turns: [makeTurn({ id: `v${mtime}` })] }));
      const live = { sessions: new Map(), available: true };

      await (store as any).loadProject('p1', '/claude/projects/p1', live);
      expect(store.getSessionTurns('p1', 's1').map(t => t.id)).toEqual(['v1']);

      mtime = 2;
      await (store as any).loadProject('p1', '/claude/projects/p1', live);
      expect(store.getSessionTurns('p1', 's1').map(t => t.id)).toEqual(['v2']);
    });

    it('ignores a cache written by an older version', () => {
      const store = new DashboardStore('/claude', '/cache');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ version: 2, entries: { p1: {} } }) as ReturnType<typeof fs.readFileSync>);

      (store as any).loadCacheFromDisk();
      expect((store as any).cacheData).toEqual({ version: 3, entries: {} });
    });

    it('survives a corrupt cache file', () => {
      const store = new DashboardStore('/claude', '/cache');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('{half-written' as ReturnType<typeof fs.readFileSync>);

      expect(() => (store as any).loadCacheFromDisk()).not.toThrow();
      expect((store as any).cacheData).toEqual({ version: 3, entries: {} });
    });

    it('writes the cache once per burst of changes, atomically and without turns', async () => {
      const store = new DashboardStore('/claude', '/cache');
      (store as any).cacheData.entries.p1 = {
        project: makeProject(),
        files: { 's.jsonl': { mtimeMs: 1, size: 1, session: makeSession({ turns: [] }) } },
        subagentFiles: {},
      };
      vi.mocked(fs.promises.writeFile).mockResolvedValue(undefined);
      vi.mocked(fs.promises.rename).mockResolvedValue(undefined);
      vi.mocked(fs.promises.mkdir).mockResolvedValue(undefined);

      (store as any).scheduleCacheSave();
      (store as any).scheduleCacheSave();
      await vi.advanceTimersByTimeAsync(CACHE_SAVE_DELAY_MS);

      expect(fs.promises.writeFile).toHaveBeenCalledTimes(1);
      const [tmpPath, body] = vi.mocked(fs.promises.writeFile).mock.calls[0];
      expect(String(tmpPath)).toMatch(/^\/cache\/project-cache\.json\.\d+\.tmp$/);
      expect(fs.promises.rename).toHaveBeenCalledWith(tmpPath, '/cache/project-cache.json');
      expect(String(body)).not.toMatch(/"turns":\[\{/);
    });
  });

  describe('removed projects', () => {
    // A fake ~/.claude/projects: project dir -> its session files.
    let dirs: Record<string, string[]>;

    function storeOverDirs() {
      dirs = { p1: ['a.jsonl'], p2: ['b.jsonl'] };
      const store = new DashboardStore('/claude');
      vi.mocked(fs.existsSync).mockImplementation(p => String(p) === '/claude/projects');
      vi.mocked(fs.readdirSync).mockImplementation(((p: fs.PathLike, options?: unknown) => {
        const dir = String(p);
        if (dir === '/claude/projects') {
          const names = Object.keys(dirs);
          return (options ? names.map(name => ({ name, isDirectory: () => true })) : names) as unknown as ReturnType<typeof fs.readdirSync>;
        }
        const files = dirs[path.basename(dir)];
        if (!files) { throw Object.assign(new Error(`ENOENT: ${dir}`), { code: 'ENOENT' }); }
        return files as unknown as ReturnType<typeof fs.readdirSync>;
      }) as typeof fs.readdirSync);
      vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1, size: 10 } as fs.Stats);
      vi.spyOn((store as any).sessionParser, 'parseFile').mockImplementation((file: unknown) =>
        makeSession({ id: path.basename(String(file), '.jsonl'), projectId: path.basename(path.dirname(String(file))) }));
      return store;
    }

    it('drops a project whose directory was deleted on refresh', async () => {
      const store = storeOverDirs();
      await store.refresh();
      expect(store.getProjects().map(p => p.id).sort()).toEqual(['p1', 'p2']);

      delete dirs.p2;
      await store.refresh();

      expect(store.getProjects().map(p => p.id)).toEqual(['p1']);
      expect(store.getProject('p2')).toBeUndefined();
      expect(store.getSessions('p2')).toEqual([]);
      expect((store as any).cacheData.entries.p2).toBeUndefined();
    });

    it('drops a project whose directory is deleted while watching', async () => {
      const store = storeOverDirs();
      await store.refresh();

      delete dirs.p2;
      await store.onFileChanged('/claude/projects/p2/b.jsonl');

      expect(store.getProject('p2')).toBeUndefined();
      expect(store.getProject('p1')).toBeDefined();
    });

    it('drops a project once its last session file is gone', async () => {
      const store = storeOverDirs();
      await store.refresh();

      dirs.p2 = [];
      await store.onFileChanged('/claude/projects/p2/b.jsonl');

      expect(store.getProject('p2')).toBeUndefined();
    });
  });
});
