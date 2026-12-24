import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { EventEmitter } from 'events';
import { LiveSessionReader, LiveSessions, LiveStatus } from './liveSessions';
import { SessionParser } from '../parsers/SessionParser';
import { SettingsParser, ClaudeSettings } from '../parsers/SettingsParser';
import type { SessionDigest } from '../parsers/sessionDigest';
import { findBaseline, FileBaseline } from '../history/fileHistory';

export interface ToolUsageStat {
  tool: string;
  count: number;
  percentage: number;
}

export interface HotFile {
  file: string;
  fullPath: string;
  editCount: number;
  projects: string[];
}

export interface ProjectedCost {
  dailyAvgCost: number;
  projectedMonthCost: number;
  currentMonthCost: number;
  daysElapsed: number;
  daysRemaining: number;
}

export interface StreakData {
  currentStreak: number;
  longestStreak: number;
  totalActiveDays: number;
}

export interface EfficiencyStats {
  avgTokensPerPrompt: number;
  avgToolCallsPerSession: number;
  avgSessionDurationMin: number;
  firstTurnResolutionRate: number;
  avgActiveRatio: number;
}

export interface WeeklyRecap {
  sessions: number;
  projects: number;
  tokens: number;
  costUsd: number;
  filesModified: number;
  topProject: string;
  topProjectTokens: number;
  longestSessionMin: number;
  mostUsedTool: string;
}

export interface RecentFileChange {
  file: string;
  fullPath: string;
  type: 'created' | 'modified';
  project: string;
  projectId: string;
  timestamp: number;
}

export interface ProductivityHour {
  hour: number;
  avgToolCalls: number;
  avgFilesModified: number;
  sessionCount: number;
}

export interface Project {
  id: string;           // url-encoded path used by claude
  name: string;         // human-readable folder name
  path: string;         // absolute path on disk
  lastActive: number;   // unix timestamp ms
  isActive: boolean;    // has an active session right now
  liveStatus?: LiveStatus | null;  // its most pressing live session's state: waiting, then busy, then idle
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
  techStack: string[];
}

export interface Session {
  id: string;
  projectId: string;
  parentSessionId: string | null;  // set for subagent sessions, null for top-level
  cwd: string | null;
  isActiveSession: boolean;
  liveStatus?: LiveStatus | null;  // what the running session is doing, from ~/.claude/sessions
  waitingFor?: string | null;      // set while waiting, e.g. "permission prompt"
  startTime: number;
  endTime: number | null;
  durationMs: number | null;
  inputTokens: number;        // fresh uncached input tokens
  cacheCreationTokens: number; // tokens written to cache
  cacheReadTokens: number;    // tokens read from cache (cheap, excluded from totalTokens)
  outputTokens: number;
  totalTokens: number;        // input + cacheCreation + output (NOT cache reads)
  costUsd: number;            // accurate cost using all 4 token types
  promptCount: number;
  toolCallCount: number;
  filesModified: string[];
  filesCreated: string[];
  turns: Turn[];
  sessionSummary: string | null;  // first user prompt as preview
  hasThinking: boolean;           // session used extended thinking
  thinkingTokens: number;         // tokens consumed by thinking blocks
  cacheHitRate: number;           // cacheRead / (input + cacheCreation + cacheRead) * 100
  subagentCostUsd: number;        // cost attributed to child subagent sessions
  idleTimeMs: number | null;      // sum of gaps >5min between assistant→user turns
  activeTimeMs: number | null;    // durationMs - idleTimeMs
  activityRatio: number | null;   // activeTimeMs / durationMs * 100
  model: string | null;           // raw detected model ID (e.g. 'claude-opus-4-8')
  pricingConfidence?: 'exact' | 'fallback'; // 'fallback' = unknown model, priced at Sonnet rates
  digest: SessionDigest;          // what analytics read from turns, so turns can stay on disk
  sourceFile: string | null;      // JSONL this session was parsed from; turns are re-read from it
}

export interface Turn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  inputTokens: number;
  outputTokens: number;
  toolCalls: ToolCall[];
  timestamp: number;
  attachments?: TurnAttachment[];  // files the user @-tagged in this prompt
  thinking?: string;    // extended-thinking text emitted before this turn's content
  isMeta?: boolean;     // injected by Claude Code (skill instructions, command templates), not typed
  isCompactSummary?: boolean;  // the summary Claude Code writes after compacting the conversation
  usage?: TurnUsage;    // the API call behind this turn; only on the first entry of each response
}

/** One API call's tokens and cost. Their sum is the session's usage. */
export interface TurnUsage {
  input: number;        // fresh, uncached input tokens
  cacheWrite: number;
  cacheWrite1h: number; // of cacheWrite, tokens written to the 1-hour cache (the rest went to the 5-minute one)
  cacheRead: number;
  output: number;
  costUsd: number;
  model: string | null;
  compacted?: boolean;  // Claude Code compacted the conversation right before this call
}

export interface TurnAttachment {
  path: string;         // absolute file path
  displayPath: string;  // project-relative path as shown in the prompt
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output?: string;
  mcpServer?: string;   // set if tool name matches mcp__<server>__<tool>
  answers?: Record<string, QuestionAnswer>;   // AskUserQuestion: question text → the user's answer
}

export interface QuestionAnswer {
  answer: string;       // chosen label(s), comma-joined for multi-select, or the user's own text
  notes?: string;
  preview?: string;     // preview of the chosen option, when the question had previews
}

export interface LiveEvent {
  type: 'tool_use' | 'session_stop' | 'notification';
  tool?: string;
  projectId?: string;
  sessionId?: string;
  timestamp: number;
}

export interface DashboardStats {
  totalProjects: number;
  activeSessionCount: number;
  tokensTodayTotal: number;
  costTodayUsd: number;
  tokensWeekTotal: number;
  costWeekUsd: number;
}

export interface PromptSearchResult {
  projectId: string;
  projectName: string;
  sessionId: string;
  turn: Turn;
  snippet: string; // highlighted match context
}

/** Lightweight cross-project session row for the dashboard Sessions tab. */
export interface SessionRow {
  id: string;
  projectId: string;
  projectName: string;
  summary: string | null;
  model: string | null;
  pricingConfidence?: 'exact' | 'fallback';
  startTime: number;
  durationMs: number | null;
  totalTokens: number;
  costUsd: number;
  subagentCostUsd: number;
  hasThinking: boolean;
  promptCount: number;
  toolCallCount: number;
  isActiveSession: boolean;
  liveStatus?: LiveStatus | null;
  waitingFor?: string | null;
}

export interface McpServer {
  name: string;
  command?: string;
  url?: string;
  type?: string;
  toolCallCount: number;   // total calls across all project sessions (0 if unused)
}

export interface MemoryFile {
  fileName: string;
  name: string;
  description: string;
  type: string;
  content: string;
}

export interface ProjectMemory {
  index: string | null;
  files: MemoryFile[];
}

export interface PlanFile {
  fileName: string;
  name: string;
  description: string;
  content: string;
}

export interface ClaudeCommit {
  hash: string;
  shortHash: string;
  author: string;
  date: number;        // unix timestamp ms
  subject: string;
  filesChanged: number;
}

export interface SessionTodoSnapshot {
  sessionId: string;
  sessionDate: number;
  sessionSummary: string | null;
  todos: { content: string; status: string }[];
  timestamp: number;
}

export interface HookConfig {
  event: string;           // e.g. 'PostToolUse', 'PreToolUse', 'Stop'
  matcher?: string;        // optional tool name matcher
  command: string;         // shell command, URL, prompt or MCP tool to run
  personal?: boolean;      // from the user's own settings, so never written to shared files
}

export interface ProjectConfig {
  claudeMd: string | null;
  mcpServers: Record<string, McpServer>;
  projectSettings: Record<string, unknown>;
  commands: { name: string; content: string }[];
  plans: PlanFile[];
  memory: ProjectMemory;
  hooks: HookConfig[];
}

const CACHE_VERSION = 3;
const TURN_CACHE_SIZE = 3;
export const CACHE_SAVE_DELAY_MS = 2_000;

interface CachedFile {
  mtimeMs: number;
  size: number;
  session: Session;   // held without turns
}

interface CacheEntry {
  project: Project;
  files: Record<string, CachedFile>;          // session JSONL name → parsed session
  subagentFiles: Record<string, CachedFile>;  // subagents/*.jsonl name → parsed session
}

interface CacheFile {
  version: number;
  entries: Record<string, CacheEntry>;
}

/** The session as ~/.claude/sessions reports it; with nothing there to read, the parser's guess stands. */
function withLiveState(session: Session, live: LiveSessions): Session {
  if (!live.available) { return session; }
  const state = live.sessions.get(session.id);
  return { ...session, isActiveSession: state !== undefined, liveStatus: state?.status ?? null, waitingFor: state?.waitingFor ?? null };
}

// A session waiting on the user matters more than one working, which matters more than one sitting idle.
const STATUS_URGENCY: LiveStatus[] = ['waiting', 'busy', 'idle'];

function mostPressingStatus(sessions: Session[]): LiveStatus | null {
  return STATUS_URGENCY.find(status => sessions.some(s => s.isActiveSession && s.liveStatus === status)) ?? null;
}

/**
 * Flattens `hooks` from settings files, shaped `{ Event: [{ matcher, hooks: [handler] }] }`.
 * Claude Code adds the files' hooks together and runs identical ones once.
 */
function readHooks(sources: { settings: ClaudeSettings; personal: boolean }[]): HookConfig[] {
  const found = new Map<string, HookConfig>();
  for (const { settings, personal } of sources) {
    for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
      if (!Array.isArray(groups)) { continue; }
      for (const group of groups as { matcher?: string; hooks?: Record<string, unknown>[] }[]) {
        if (!Array.isArray(group?.hooks)) { continue; }
        for (const handler of group.hooks) {
          const command = describeHandler(handler);
          if (!command) { continue; }
          const matcher = group.matcher || undefined;
          const key = JSON.stringify([event, matcher, command]);
          // A hook the project also defines is not only personal.
          found.set(key, { event, matcher, command, personal: personal && (found.get(key)?.personal ?? true) });
        }
      }
    }
  }
  return [...found.values()];
}

function describeHandler(handler: Record<string, unknown> | null): string | undefined {
  const { command, args, url, prompt, server, tool } = handler ?? {};
  if (typeof command === 'string') { return Array.isArray(args) ? [command, ...args].join(' ') : command; }
  if (typeof url === 'string') { return url; }
  if (typeof prompt === 'string') { return prompt; }
  return typeof server === 'string' && typeof tool === 'string' ? `${server}/${tool}` : undefined;
}

export class DashboardStore extends EventEmitter {
  private claudeDir: string;
  private cacheDir: string | null;
  private cacheData: CacheFile = { version: CACHE_VERSION, entries: {} };
  private projects: Map<string, Project> = new Map();
  private sessions: Map<string, Session[]> = new Map();         // projectId -> sessions
  private subagentSessions: Map<string, Session[]> = new Map(); // projectId -> subagent sessions
  private activeSessions: Map<string, Session> = new Map();     // sessionId -> session
  private sessionParser: SessionParser;
  private settingsParser: SettingsParser;
  private emitDebounce?: NodeJS.Timeout;
  // Full turns for recently opened sessions, keyed by file, least recent first.
  private turnCache: Map<string, Turn[]> = new Map();
  private liveSessions: LiveSessionReader;

  constructor(claudeDir: string, cacheDir?: string) {
    super();
    this.claudeDir = claudeDir;
    this.cacheDir = cacheDir ?? null;
    this.sessionParser = new SessionParser();
    this.settingsParser = new SettingsParser();
    this.liveSessions = new LiveSessionReader(claudeDir);
  }

  private getCachePath(): string | null {
    if (!this.cacheDir) { return null; }
    return path.join(this.cacheDir, 'project-cache.json');
  }

  private loadCacheFromDisk() {
    const cachePath = this.getCachePath();
    if (!cachePath || !fs.existsSync(cachePath)) { return; }
    try {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as CacheFile;
      if (data.version === CACHE_VERSION) { this.cacheData = data; }
    } catch { /* ignore corrupt cache */ }
  }

  private cacheSaveTimer?: NodeJS.Timeout;

  /**
   * Saves the cache once a burst of changes settles, off the extension host's
   * critical path. Writing a per-process temp file and renaming it means another
   * window never reads a half-written cache.
   */
  private scheduleCacheSave() {
    const cachePath = this.getCachePath();
    if (!cachePath) { return; }
    if (this.cacheSaveTimer) { clearTimeout(this.cacheSaveTimer); }
    this.cacheSaveTimer = setTimeout(async () => {
      const tmpPath = `${cachePath}.${process.pid}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
        await fs.promises.writeFile(tmpPath, JSON.stringify(this.cacheData));
        await fs.promises.rename(tmpPath, cachePath);
      } catch { /* the cache is an optimisation; a failed save costs one re-parse */ }
    }, CACHE_SAVE_DELAY_MS);
  }

  /**
   * One session file, reused from the cache while its mtime and size match and
   * parsed otherwise — so a change re-parses that file alone. Held without turns.
   */
  private loadSessionFile(
    dir: string,
    file: string,
    projectId: string,
    previous: Record<string, CachedFile> | undefined,
    into: Record<string, CachedFile>,
    annotate: (filePath: string, session: Session) => Session = (_filePath, session) => session,
  ): Session | null {
    const filePath = path.join(dir, file);
    let stat: fs.Stats;
    try { stat = fs.statSync(filePath); } catch { return null; }

    // A session still active when parsed carries "now"-relative fields (no
    // endTime or duration, active flag set); keep re-parsing it until it settles,
    // or a session that finished would stay frozen in its live snapshot.
    const hit = previous?.[file];
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size && !hit.session.isActiveSession) {
      into[file] = hit;
      return hit.session;
    }

    // Re-parsing means the file changed; any turns read from it before are stale,
    // whether or not the watcher reported the change.
    this.turnCache.delete(filePath);
    const parsed = this.sessionParser.parseFile(filePath, projectId);
    if (!parsed) { return null; }
    const session = annotate(filePath, { ...parsed, turns: [] });
    into[file] = { mtimeMs: stat.mtimeMs, size: stat.size, session };
    return session;
  }

  private debouncedEmitUpdated() {
    if (this.emitDebounce) { clearTimeout(this.emitDebounce); }
    this.emitDebounce = setTimeout(() => this.emit('updated'), 200);
  }

  async initialize() {
    await this.scanProjects();
    this.emit('updated');
  }

  async refresh() {
    await this.scanProjects();
    this.emit('updated');
  }

  private async scanProjects() {
    this.loadCacheFromDisk();
    const projectsDir = path.join(this.claudeDir, 'projects');
    const entries = fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir, { withFileTypes: true }) : [];

    // Read live sessions once for all projects instead of per-project
    const live = this.liveSessions.read();
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.isDirectory()) { continue; }
      seen.add(entry.name);
      await this.loadProject(entry.name, path.join(projectsDir, entry.name), live);
    }
    // A project whose directory is gone would otherwise stay listed until restart.
    for (const id of [...this.projects.keys(), ...Object.keys(this.cacheData.entries)]) {
      if (!seen.has(id)) { this.forgetProject(id); }
    }
    this.scheduleCacheSave();
  }

  private forgetProject(id: string) {
    this.projects.delete(id);
    this.sessions.delete(id);
    this.subagentSessions.delete(id);
    delete this.cacheData.entries[id];
  }

  /**
   * Parse the project's subagent transcripts — stores the full sessions and
   * returns their cost keyed by parent session ID for attribution. Claude Code
   * writes them to <project>/<sessionId>/subagents/agent-<agentId>.jsonl; each
   * line's own `sessionId` is the parent's, so the parent is read off the folder.
   */
  private loadSubagentSessions(
    projectDir: string,
    encodedId: string,
    previous: Record<string, CachedFile> | undefined,
    into: Record<string, CachedFile>,
  ): Map<string, number> {
    const costs = new Map<string, number>();
    const parsed: Session[] = [];
    let sessionDirs: string[] = [];
    try {
      sessionDirs = fs.readdirSync(projectDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
    } catch { /* the project directory was deleted */ }

    for (const parentId of sessionDirs) {
      let files: string[];
      try {
        files = fs.readdirSync(path.join(projectDir, parentId, 'subagents')).filter(f => f.endsWith('.jsonl'));
      } catch {
        continue;   // a session that ran no subagents, or another folder such as memory/
      }
      for (const file of files) {
        // Relative to the project, so the cache key stays unique across sessions.
        const session = this.loadSessionFile(projectDir, path.join(parentId, 'subagents', file), encodedId, previous, into,
          (_filePath, s) => ({ ...s, parentSessionId: parentId }));
        if (!session) { continue; }
        parsed.push(session);
        costs.set(parentId, (costs.get(parentId) ?? 0) + session.costUsd);
      }
    }
    this.subagentSessions.set(encodedId, parsed);
    return costs;
  }

  private async loadProject(encodedId: string, projectDir: string, live?: LiveSessions) {
    let sessionFiles: string[];
    try {
      sessionFiles = fs.readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
    } catch {
      sessionFiles = []; // the directory was deleted
    }
    if (sessionFiles.length === 0) {
      this.forgetProject(encodedId);
      return;
    }

    try {

      // Use the provided live sessions or read them (e.g. when called from onFileChanged)
      if (!live) { live = this.liveSessions.read(); }

      // Unchanged files come from the cache; only changed ones are parsed.
      const previous = this.cacheData.entries[encodedId];
      const files: Record<string, CachedFile> = {};
      const subagentFiles: Record<string, CachedFile> = {};
      const subagentCosts = this.loadSubagentSessions(projectDir, encodedId, previous?.subagentFiles, subagentFiles);

      let totalTokens = 0;
      let totalCostUsd = 0;
      let lastActive = 0;
      let sessionCount = 0;
      let resolvedCwd: string | null = null;
      const parsedSessions: Session[] = [];

      for (const file of sessionFiles) {
        const loaded = this.loadSessionFile(projectDir, file, encodedId, previous?.files, files);
        if (!loaded) { continue; }
        // A fresh copy per load: subagent costs are attributed onto it below,
        // and the cached original must not accumulate them across reloads.
        const session: Session = { ...withLiveState(loaded, live), subagentCostUsd: 0 };
        if (!resolvedCwd && session.cwd) { resolvedCwd = session.cwd; }
        parsedSessions.push(session);
        totalTokens += session.totalTokens;
        totalCostUsd += session.costUsd;
        sessionCount++;
        const sessionLatest = session.endTime ?? session.digest.lastTurnAt ?? session.startTime;
        if (sessionLatest > lastActive) { lastActive = sessionLatest; }
      }

      // Attribute subagent costs to their parent session, or to the newest one
      // when the parent's transcript is gone, so the project total stays whole.
      const newest = parsedSessions.length > 0
        ? parsedSessions.reduce((a, b) => a.startTime > b.startTime ? a : b)
        : null;
      for (const [parentId, cost] of subagentCosts) {
        const target = parsedSessions.find(s => s.id === parentId) ?? newest;
        if (target) {
          (target as any).subagentCostUsd = ((target as any).subagentCostUsd ?? 0) + cost;
          totalCostUsd += cost;
        }
      }

      // Fall back to decoding the directory name if cwd wasn't found in any session
      const projectPath = resolvedCwd ?? ('/' + encodedId.replace(/^-/, '').replace(/-/g, '/'));
      const name = path.basename(projectPath);
      const isActive = parsedSessions.some(s => s.isActiveSession);

      const project: Project = {
        id: encodedId,
        name,
        path: projectPath,
        lastActive,
        isActive,
        liveStatus: mostPressingStatus(parsedSessions),
        sessionCount,
        totalTokens,
        totalCostUsd,
        techStack: this.detectTechStack(projectPath),
      };

      this.projects.set(encodedId, project);
      this.sessions.set(encodedId, parsedSessions);

      // Update cache entry for this project
      this.cacheData.entries[encodedId] = { project, files, subagentFiles };
    } catch (e) {
      console.error(`Failed to load project ${encodedId}:`, e);
    }
  }

  private detectTechStack(projectPath: string): string[] {
    if (!fs.existsSync(projectPath)) { return []; }
    const stack: string[] = [];
    const files = (() => { try { return fs.readdirSync(projectPath); } catch { return []; } })();
    if (files.includes('package.json')) { stack.push('Node.js'); }
    if (files.includes('tsconfig.json')) { stack.push('TypeScript'); }
    if (files.includes('pyproject.toml') || files.includes('requirements.txt')) { stack.push('Python'); }
    if (files.includes('go.mod')) { stack.push('Go'); }
    if (files.includes('Cargo.toml')) { stack.push('Rust'); }
    return stack;
  }

  getProjects(): Project[] {
    return Array.from(this.projects.values()).sort((a, b) => b.lastActive - a.lastActive);
  }

  getProject(id: string): Project | undefined {
    return this.projects.get(id);
  }

  getSessions(projectId: string): Session[] {
    return this.sessions.get(projectId) ?? [];
  }

  getSubagentSessions(projectId: string): Session[] {
    return this.subagentSessions.get(projectId) ?? [];
  }

  private getSessionTotalCost(session: Session): number {
    return session.costUsd + (session.subagentCostUsd ?? 0);
  }

  getStats(): DashboardStats {
    const now = Date.now();
    const dayMs = 86_400_000;
    const weekMs = 7 * dayMs;
    const projects = this.getProjects();

    let tokensTodayTotal = 0;
    let tokensWeekTotal = 0;
    let costTodayUsd = 0;
    let costWeekUsd = 0;
    let activeSessionCount = 0;

    for (const project of projects) {
      const sessions = this.getSessions(project.id);
      for (const session of sessions) {
        if (session.isActiveSession) { activeSessionCount++; }
        if (session.startTime > now - dayMs) { tokensTodayTotal += session.totalTokens; costTodayUsd += this.getSessionTotalCost(session); }
        if (session.startTime > now - weekMs) { tokensWeekTotal += session.totalTokens; costWeekUsd += this.getSessionTotalCost(session); }
      }
    }

    return {
      totalProjects: projects.length,
      activeSessionCount,
      tokensTodayTotal,
      costTodayUsd,
      tokensWeekTotal,
      costWeekUsd,
    };
  }

  getUsageOverTime(days: number): { date: string; tokens: number; costUsd: number }[] {
    const now = Date.now();
    const dayMs = 86_400_000;
    const result: { date: string; tokens: number; costUsd: number }[] = [];

    for (let i = days - 1; i >= 0; i--) {
      const dayStart = now - (i + 1) * dayMs;
      const dayEnd = now - i * dayMs;
      const d = new Date(dayStart);
      const dateStr = `${d.getMonth() + 1}/${d.getDate()}`;

      let tokens = 0;
      let costUsd = 0;
      for (const [, sessions] of this.sessions) {
        for (const session of sessions) {
          if (session.startTime >= dayStart && session.startTime < dayEnd) {
            tokens += session.totalTokens;
            costUsd += this.getSessionTotalCost(session);
          }
        }
      }
      result.push({ date: dateStr, tokens, costUsd });
    }

    return result;
  }

  getUsageByProject(): { id: string; name: string; tokens: number; costUsd: number }[] {
    const projects = this.getProjects();
    return projects
      .map(p => ({
        id: p.id,
        name: p.name,
        tokens: p.totalTokens,
        costUsd: p.totalCostUsd,
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 10);
  }

  getHeatmapData(): { hour: number; day: number; tokens: number }[] {
    // day 0=Sun..6=Sat, hour 0-23
    const grid: Map<string, number> = new Map();

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        if (!session.startTime) { continue; }
        const d = new Date(session.startTime);
        const hour = d.getHours();
        const day = d.getDay();
        const key = `${day}:${hour}`;
        grid.set(key, (grid.get(key) ?? 0) + session.totalTokens);
      }
    }

    const result: { hour: number; day: number; tokens: number }[] = [];
    for (let day = 0; day < 7; day++) {
      for (let hour = 0; hour < 24; hour++) {
        const key = `${day}:${hour}`;
        result.push({ hour, day, tokens: grid.get(key) ?? 0 });
      }
    }
    return result;
  }

  searchPrompts(query: string): PromptSearchResult[] {
    if (!query || query.trim().length === 0) { return []; }
    const q = query.trim().toLowerCase();
    const results: PromptSearchResult[] = [];

    for (const project of this.getProjects()) {
      const sessions = this.getSessions(project.id);
      for (const session of sessions) {
        for (const turn of session.digest.userTurns) {
          const content = turn.content.toLowerCase();
          const idx = content.indexOf(q);
          if (idx === -1) { continue; }

          const start = Math.max(0, idx - 40);
          const end = Math.min(turn.content.length, idx + q.length + 40);
          const snippet = (start > 0 ? '...' : '') + turn.content.slice(start, end) + (end < turn.content.length ? '...' : '');

          results.push({
            projectId: project.id,
            projectName: project.name,
            sessionId: session.id,
            turn,
            snippet,
          });
        }
      }
    }

    return results;
  }

  getPromptPatterns(): { category: string; count: number }[] {
    const counts: Record<string, number> = {
      'Fix/Bug': 0,
      'Explain': 0,
      'Refactor': 0,
      'Feature': 0,
      'Test': 0,
      'Other': 0,
    };

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        for (const turn of session.digest.userTurns) {
          if (!turn.content) { continue; }
          const text = turn.content;

          if (/\b(fix|bug|error|crash|broken|issue|fail|wrong|debug)\b/i.test(text)) {
            counts['Fix/Bug']++;
          } else if (/\b(explain|what|how|why|understand|describe|help me|tell me)\b/i.test(text)) {
            counts['Explain']++;
          } else if (/\b(refactor|clean|improve|optimize|restructure|simplify)\b/i.test(text)) {
            counts['Refactor']++;
          } else if (/\b(add|create|implement|build|make|new feature|generate)\b/i.test(text)) {
            counts['Feature']++;
          } else if (/\b(test|spec|unit|e2e|coverage|jest|vitest)\b/i.test(text)) {
            counts['Test']++;
          } else {
            counts['Other']++;
          }
        }
      }
    }

    return Object.entries(counts).map(([category, count]) => ({ category, count }));
  }

  getProjectConfig(projectId: string): ProjectConfig {
    const project = this.projects.get(projectId);
    if (!project) {
      return { claudeMd: null, mcpServers: {}, projectSettings: {}, commands: [], plans: [], memory: { index: null, files: [] }, hooks: [] };
    }

    const claudeMd = this.settingsParser.readClaudeMd(project.path);
    const projectSettings = this.settingsParser.readProjectSettings(project.path);
    const globalSettings = this.settingsParser.readGlobalSettings(this.claudeDir);
    const userClaudeJson = this.settingsParser.readUserClaudeJson(os.homedir());
    const projectMcpJson = this.settingsParser.readProjectMcpJson(project.path);

    // Merge MCP servers from all sources (lower priority first, higher overrides)
    // Order: global settings < ~/.claude.json (user) < project .claude/settings.json < project .mcp.json
    const rawGlobalMcp = (globalSettings.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
    const rawUserMcp = (userClaudeJson.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
    const rawProjectSettingsMcp = (projectSettings.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
    const rawProjectMcpJson = (projectMcpJson.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
    const rawMcp: Record<string, Record<string, unknown>> = { ...rawGlobalMcp, ...rawUserMcp, ...rawProjectSettingsMcp, ...rawProjectMcpJson };

    const mcpServers: Record<string, McpServer> = {};
    for (const [name, raw] of Object.entries(rawMcp)) {
      mcpServers[name] = {
        name,
        command: raw.command as string | undefined,
        url: raw.url as string | undefined,
        type: raw.type as string | undefined,
        toolCallCount: 0,
      };
    }

    // Aggregate MCP tool call counts from all sessions for this project
    const allSessions = [
      ...(this.sessions.get(projectId) ?? []),
      ...(this.subagentSessions.get(projectId) ?? []),
    ];
    for (const session of allSessions) {
      for (const [server, count] of Object.entries(session.digest.mcpCounts)) {
        if (mcpServers[server]) { mcpServers[server].toolCallCount += count; }
      }
    }

    const commands = this.settingsParser.readProjectCommands(project.path);
    const plans = this.settingsParser.readProjectPlans(project.path);
    const memory = this.settingsParser.readProjectMemory(this.claudeDir, projectId);

    const hooks = readHooks([
      { settings: globalSettings, personal: true },
      { settings: projectSettings, personal: false },
      { settings: this.settingsParser.readLocalProjectSettings(project.path), personal: true },
    ]);

    return {
      claudeMd,
      mcpServers,
      projectSettings: projectSettings as Record<string, unknown>,
      commands,
      plans,
      memory,
      hooks,
    };
  }

  getProjectTodos(projectId: string): SessionTodoSnapshot[] {
    const sessions = this.getSessions(projectId);
    const results: SessionTodoSnapshot[] = [];

    for (const session of sessions) {
      const last = session.digest.lastTodos;
      if (!last) { continue; }
      const todos = (last.todos as Array<{ content?: string; status?: string }>)
        .map(t => ({ content: t.content ?? '', status: t.status ?? 'pending' }));
      results.push({
        sessionId: session.id,
        sessionDate: session.startTime,
        sessionSummary: session.sessionSummary,
        todos,
        timestamp: last.timestamp,
      });
    }

    results.sort((a, b) => b.timestamp - a.timestamp);
    return results;
  }

  getClaudeCommits(projectId: string): ClaudeCommit[] {
    const project = this.projects.get(projectId);
    if (!project) { return []; }

    try {
      // Use git log with --grep to find commits co-authored by Claude
      const raw = execSync(
        'git log --all --grep="Co-Authored-By:.*Claude" --format="%H|%an|%at|%s" --shortstat -100',
        { cwd: project.path, timeout: 5000, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );

      const commits: ClaudeCommit[] = [];
      const lines = raw.trim().split('\n').filter(Boolean);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes('|')) { continue; }
        const [hash, author, atStr, ...subjectParts] = line.split('|');
        const subject = subjectParts.join('|');

        // Next line might be the --shortstat line
        let filesChanged = 0;
        if (i + 1 < lines.length) {
          const statLine = lines[i + 1];
          const filesMatch = statLine.match(/(\d+) file/);
          if (filesMatch) {
            filesChanged = parseInt(filesMatch[1], 10);
            i++; // skip the stat line
          }
        }

        commits.push({
          hash,
          shortHash: hash.slice(0, 8),
          author,
          date: parseInt(atStr, 10) * 1000,
          subject,
          filesChanged,
        });
      }

      return commits;
    } catch {
      // Not a git repo or git not available
      return [];
    }
  }

  getMonthlyTokens(): number {
    return this.getMonthlyUsage().tokens;
  }

  getMonthlyUsage(): { tokens: number; costUsd: number } {
    const now = Date.now();
    const d = new Date(now);
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    let tokens = 0;
    let costUsd = 0;

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        if (session.startTime >= monthStart) {
          tokens += session.totalTokens;
          costUsd += this.getSessionTotalCost(session);
        }
      }
    }
    return { tokens, costUsd };
  }

  getAllPrompts(): PromptSearchResult[] {
    const results: PromptSearchResult[] = [];

    for (const project of this.getProjects()) {
      const sessions = this.getSessions(project.id);
      for (const session of sessions) {
        for (const turn of session.digest.userTurns) {
          if (!turn.content) { continue; }
          results.push({
            projectId: project.id,
            projectName: project.name,
            sessionId: session.id,
            turn,
            snippet: turn.content.slice(0, 120) + (turn.content.length > 120 ? '...' : ''),
          });
        }
      }
    }

    // Sort newest first, cap at 500
    results.sort((a, b) => b.turn.timestamp - a.turn.timestamp);
    return results.slice(0, 500);
  }

  /** Lightweight cross-project session rows for the dashboard Sessions tab (no turns). */
  getAllSessionRows(): SessionRow[] {
    const rows: SessionRow[] = [];
    for (const project of this.getProjects()) {
      for (const s of this.getSessions(project.id)) {
        rows.push({
          id: s.id,
          projectId: project.id,
          projectName: project.name,
          summary: s.sessionSummary,
          model: s.model,
          pricingConfidence: s.pricingConfidence,
          startTime: s.startTime,
          durationMs: s.durationMs,
          totalTokens: s.totalTokens,
          costUsd: s.costUsd,
          subagentCostUsd: s.subagentCostUsd,
          hasThinking: s.hasThinking,
          promptCount: s.promptCount,
          toolCallCount: s.toolCallCount,
          isActiveSession: s.isActiveSession,
          liveStatus: s.liveStatus ?? null,
          waitingFor: s.waitingFor ?? null,
        });
      }
    }
    rows.sort((a, b) => b.startTime - a.startTime);
    return rows;
  }

  handleLiveEvent(event: LiveEvent) {
    // The Stop hook fires when a turn ends, not when the session closes, so the
    // session files decide what it is doing now; the hook is only the fallback.
    if (event.type === 'session_stop' && event.sessionId && !this.refreshLiveSessions()) {
      for (const [projectId, sessions] of this.sessions) {
        for (const session of sessions) {
          if (session.id === event.sessionId && session.isActiveSession) {
            (session as any).isActiveSession = false;
            const project = this.projects.get(projectId);
            if (project) {
              project.isActive = sessions.some(s => s.isActiveSession);
            }
            break;
          }
        }
      }
    }
    this.emit('liveEvent', event);
    this.debouncedEmitUpdated();
  }

  /**
   * Re-reads which sessions are running and what they're doing, without
   * re-parsing transcripts: a session can stop on a permission prompt without
   * writing a line. Returns false when there are no session files to read.
   */
  refreshLiveSessions(): boolean {
    const live = this.liveSessions.read();
    if (!live.available) { return false; }
    let changed = false;
    for (const [projectId, sessions] of this.sessions) {
      const next = sessions.map(s => {
        const updated = withLiveState(s, live);
        const same = updated.isActiveSession === s.isActiveSession
          && updated.liveStatus === (s.liveStatus ?? null)
          && updated.waitingFor === (s.waitingFor ?? null);
        if (same) { return s; }
        changed = true;
        return updated;
      });
      this.sessions.set(projectId, next);
      const project = this.projects.get(projectId);
      if (project) {
        this.projects.set(projectId, { ...project, isActive: next.some(s => s.isActiveSession), liveStatus: mostPressingStatus(next) });
      }
    }
    if (changed) { this.debouncedEmitUpdated(); }
    return true;
  }

  /**
   * A session's full turns, read from its JSONL on demand. Only digests stay in
   * memory; the few most recently opened sessions are kept so switching back
   * and forth doesn't re-parse a large file.
   */
  getSessionTurns(projectId: string, sessionId: string): Turn[] {
    const session = this.findSession(projectId, sessionId);
    if (!session?.sourceFile) { return []; }

    const file = session.sourceFile;
    const cached = this.turnCache.get(file);
    if (cached) {
      this.turnCache.delete(file);
      this.turnCache.set(file, cached);
      return cached;
    }

    const turns = this.sessionParser.parseFile(file, projectId)?.turns ?? [];
    this.turnCache.set(file, turns);
    if (this.turnCache.size > TURN_CACHE_SIZE) {
      this.turnCache.delete(this.turnCache.keys().next().value as string);
    }
    return turns;
  }

  /**
   * A file the session edited, as it was before the session touched it, plus
   * when the session ended. Null when the session didn't edit it or left no
   * history of it.
   */
  getFileBaseline(projectId: string, sessionId: string, filePath: string): { baseline: FileBaseline; endTime: number | null } | null {
    const session = this.findSession(projectId, sessionId);
    if (!session?.filesModified.includes(filePath)) { return null; }
    const baseline = findBaseline(this.claudeDir, session.id, filePath, session.filesCreated.includes(filePath));
    return baseline ? { baseline, endTime: session.endTime } : null;
  }

  private findSession(projectId: string, sessionId: string): Session | undefined {
    return (this.sessions.get(projectId) ?? []).find(s => s.id === sessionId)
      ?? (this.subagentSessions.get(projectId) ?? []).find(s => s.id === sessionId);
  }

  async onFileChanged(filePath: string) {
    // The live session is appended to constantly; never serve its old turns.
    this.turnCache.delete(filePath);
    const projectsDir = path.join(this.claudeDir, 'projects');
    const rel = path.relative(projectsDir, filePath);
    const projectId = rel.split(path.sep)[0];
    if (projectId) {
      const projectDir = path.join(projectsDir, projectId);
      await this.loadProject(projectId, projectDir);
      this.scheduleCacheSave();
      this.debouncedEmitUpdated();
    }
  }

  getToolUsageStats(): ToolUsageStat[] {
    const counts: Map<string, number> = new Map();
    let total = 0;

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        for (const [tool, count] of Object.entries(session.digest.toolCounts)) {
          counts.set(tool, (counts.get(tool) ?? 0) + count);
          total += count;
        }
      }
    }

    if (total === 0) { return []; }

    return Array.from(counts.entries())
      .map(([tool, count]) => ({
        tool,
        count,
        percentage: Math.round((count / total) * 100 * 10) / 10,
      }))
      .sort((a, b) => b.count - a.count);
  }

  getHotFiles(limit = 20): HotFile[] {
    // key: fullPath -> { file, fullPath, editCount, projectSet }
    const map: Map<string, { file: string; fullPath: string; editCount: number; projects: Set<string> }> = new Map();

    for (const project of this.getProjects()) {
      const sessions = this.getSessions(project.id);
      for (const session of sessions) {
        for (const fp of session.filesModified) {
          const existing = map.get(fp);
          if (existing) {
            existing.editCount++;
            existing.projects.add(project.name);
          } else {
            map.set(fp, {
              file: path.basename(fp),
              fullPath: fp,
              editCount: 1,
              projects: new Set([project.name]),
            });
          }
        }
      }
    }

    return Array.from(map.values())
      .sort((a, b) => b.editCount - a.editCount)
      .slice(0, limit)
      .map(({ file, fullPath, editCount, projects }) => ({
        file,
        fullPath,
        editCount,
        projects: Array.from(projects),
      }));
  }

  getProjectedCost(): ProjectedCost {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const daysElapsed = Math.max(1, now.getDate());
    const daysRemaining = daysInMonth - daysElapsed;

    let currentMonthCost = 0;
    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        if (session.startTime >= monthStart) {
          currentMonthCost += this.getSessionTotalCost(session);
        }
      }
    }

    const dailyAvgCost = currentMonthCost / daysElapsed;
    const projectedMonthCost = dailyAvgCost * daysInMonth;

    return {
      dailyAvgCost,
      projectedMonthCost,
      currentMonthCost,
      daysElapsed,
      daysRemaining,
    };
  }

  getStreak(): StreakData {
    const dateSet: Set<string> = new Set();

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        if (!session.startTime) { continue; }
        const d = new Date(session.startTime);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        dateSet.add(key);
      }
    }

    const sortedDates = Array.from(dateSet).sort();
    const totalActiveDays = sortedDates.length;

    if (totalActiveDays === 0) {
      return { currentStreak: 0, longestStreak: 0, totalActiveDays: 0 };
    }

    // Helper: get YYYY-MM-DD string for a Date offset by N days from today
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const getDateStr = (offsetDays: number): string => {
      const d = new Date(today);
      d.setDate(d.getDate() - offsetDays);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    // currentStreak: count consecutive days going backwards from today (or yesterday)
    let currentStreak = 0;
    let offset = dateSet.has(todayStr) ? 0 : 1;
    while (dateSet.has(getDateStr(offset))) {
      currentStreak++;
      offset++;
    }

    // longestStreak: iterate sorted dates
    let longestStreak = 1;
    let runLen = 1;
    for (let i = 1; i < sortedDates.length; i++) {
      const prev = new Date(sortedDates[i - 1]);
      const curr = new Date(sortedDates[i]);
      const diffDays = Math.round((curr.getTime() - prev.getTime()) / 86_400_000);
      if (diffDays === 1) {
        runLen++;
        if (runLen > longestStreak) { longestStreak = runLen; }
      } else {
        runLen = 1;
      }
    }

    return { currentStreak, longestStreak, totalActiveDays };
  }

  getEfficiencyStats(): EfficiencyStats {
    let totalTokens = 0;
    let totalPrompts = 0;
    let totalToolCalls = 0;
    let totalSessions = 0;
    let totalDurationMs = 0;
    let durationCount = 0;
    let singlePromptSessions = 0;
    let totalActiveRatio = 0;
    let activeRatioCount = 0;

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        totalSessions++;
        totalTokens += session.totalTokens;
        totalPrompts += session.promptCount;
        totalToolCalls += session.toolCallCount;
        if (session.durationMs !== null) {
          totalDurationMs += session.durationMs;
          durationCount++;
        }
        if (session.promptCount === 1) { singlePromptSessions++; }
        if (session.activityRatio !== null && session.activityRatio !== undefined) {
          totalActiveRatio += session.activityRatio;
          activeRatioCount++;
        }
      }
    }

    return {
      avgTokensPerPrompt: totalPrompts > 0 ? Math.round(totalTokens / totalPrompts) : 0,
      avgToolCallsPerSession: totalSessions > 0 ? Math.round((totalToolCalls / totalSessions) * 10) / 10 : 0,
      avgSessionDurationMin: durationCount > 0 ? Math.round((totalDurationMs / durationCount / 60000) * 10) / 10 : 0,
      firstTurnResolutionRate: totalSessions > 0 ? Math.round((singlePromptSessions / totalSessions) * 1000) / 10 : 0,
      avgActiveRatio: activeRatioCount > 0 ? Math.round((totalActiveRatio / activeRatioCount) * 10) / 10 : 0,
    };
  }

  getWeeklyRecap(): WeeklyRecap {
    const now = Date.now();
    const weekAgo = now - 7 * 86_400_000;
    const projectTokenMap: Map<string, { name: string; tokens: number }> = new Map();
    const toolCounts: Map<string, number> = new Map();

    let sessions = 0;
    let tokens = 0;
    let costUsd = 0;
    let filesModifiedSet: Set<string> = new Set();
    let longestSessionMs = 0;
    const projectsInWeek: Set<string> = new Set();

    for (const project of this.getProjects()) {
      for (const session of this.getSessions(project.id)) {
        if (session.startTime < weekAgo) { continue; }
        sessions++;
        tokens += session.totalTokens;
        costUsd += this.getSessionTotalCost(session);
        session.filesModified.forEach(f => filesModifiedSet.add(f));
        projectsInWeek.add(project.id);

        if (session.durationMs && session.durationMs > longestSessionMs) {
          longestSessionMs = session.durationMs;
        }

        const existing = projectTokenMap.get(project.id);
        if (existing) {
          existing.tokens += session.totalTokens;
        } else {
          projectTokenMap.set(project.id, { name: project.name, tokens: session.totalTokens });
        }

        for (const [tool, count] of Object.entries(session.digest.toolCounts)) {
          toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + count);
        }
      }
    }

    let topProject = '';
    let topProjectTokens = 0;
    for (const { name, tokens: t } of projectTokenMap.values()) {
      if (t > topProjectTokens) { topProjectTokens = t; topProject = name; }
    }

    let mostUsedTool = '';
    let maxToolCount = 0;
    for (const [tool, count] of toolCounts.entries()) {
      if (count > maxToolCount) { maxToolCount = count; mostUsedTool = tool; }
    }

    return {
      sessions,
      projects: projectsInWeek.size,
      tokens,
      costUsd,
      filesModified: filesModifiedSet.size,
      topProject,
      topProjectTokens,
      longestSessionMin: Math.round(longestSessionMs / 60000 * 10) / 10,
      mostUsedTool,
    };
  }

  getRecentFileChanges(days = 7): RecentFileChange[] {
    const cutoff = Date.now() - days * 86_400_000;
    const changes: RecentFileChange[] = [];

    for (const project of this.getProjects()) {
      for (const session of this.getSessions(project.id)) {
        if (session.startTime < cutoff) { continue; }
        for (const fp of session.filesModified) {
          const isCreated = session.filesCreated?.includes(fp);
          changes.push({
            file: path.basename(fp),
            fullPath: fp,
            type: isCreated ? 'created' : 'modified',
            project: project.name,
            projectId: project.id,
            timestamp: session.startTime,
          });
        }
      }
    }

    // Sort newest first
    changes.sort((a, b) => b.timestamp - a.timestamp);
    return changes;
  }

  getProjectStats(projectId: string): {
    usageOverTime: { date: string; tokens: number; costUsd: number }[];
    toolUsage: ToolUsageStat[];
    promptPatterns: { category: string; count: number }[];
    efficiency: EfficiencyStats;
    recentToolCalls: { tool: string; input: Record<string, unknown>; sessionId: string; sessionDate: number; timestamp: number }[];
    weeklyStats: { sessions: number; tokens: number; costUsd: number; dailyBreakdown: { date: string; tokens: number; costUsd: number; sessions: number }[] };
  } {
    const sessions = this.getSessions(projectId);
    const now = Date.now();
    const dayMs = 86_400_000;

    // Usage over last 30 days
    const usageOverTime: { date: string; tokens: number; costUsd: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const dayStart = now - (i + 1) * dayMs;
      const dayEnd   = now - i * dayMs;
      const d = new Date(dayStart);
      const dateStr = `${d.getMonth() + 1}/${d.getDate()}`;
      let tokens = 0; let costUsd = 0;
      for (const s of sessions) {
        if (s.startTime >= dayStart && s.startTime < dayEnd) {
          tokens  += s.totalTokens;
          costUsd += this.getSessionTotalCost(s);
        }
      }
      usageOverTime.push({ date: dateStr, tokens, costUsd });
    }

    // Tool usage
    const toolCounts: Map<string, number> = new Map();
    let totalTools = 0;
    for (const s of sessions) {
      for (const [tool, count] of Object.entries(s.digest.toolCounts)) {
        toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + count);
        totalTools += count;
      }
    }
    const toolUsage: ToolUsageStat[] = Array.from(toolCounts.entries())
      .map(([tool, count]) => ({ tool, count, percentage: totalTools > 0 ? Math.round((count / totalTools) * 1000) / 10 : 0 }))
      .sort((a, b) => b.count - a.count);

    // Prompt patterns
    const counts: Record<string, number> = { 'Fix/Bug': 0, 'Explain': 0, 'Refactor': 0, 'Feature': 0, 'Test': 0, 'Other': 0 };
    for (const s of sessions) {
      for (const t of s.digest.userTurns) {
        if (!t.content) { continue; }
        if (/\b(fix|bug|error|crash|broken|issue|fail|wrong|debug)\b/i.test(t.content))         { counts['Fix/Bug']++; }
        else if (/\b(explain|what|how|why|understand|describe|help me|tell me)\b/i.test(t.content)) { counts['Explain']++; }
        else if (/\b(refactor|clean|improve|optimize|restructure|simplify)\b/i.test(t.content))     { counts['Refactor']++; }
        else if (/\b(add|create|implement|build|make|new feature|generate)\b/i.test(t.content))     { counts['Feature']++; }
        else if (/\b(test|spec|unit|e2e|coverage|jest|vitest)\b/i.test(t.content))                  { counts['Test']++; }
        else                                                                                          { counts['Other']++; }
      }
    }
    const promptPatterns = Object.entries(counts).map(([category, count]) => ({ category, count }));

    // Efficiency
    let totalTokens = 0, totalPrompts = 0, totalToolCalls = 0;
    let totalDurationMs = 0, durationCount = 0, singlePromptSessions = 0;
    let totalActiveRatio = 0, activeRatioCount = 0;
    for (const s of sessions) {
      totalTokens    += s.totalTokens;
      totalPrompts   += s.promptCount;
      totalToolCalls += s.toolCallCount;
      if (s.durationMs !== null) { totalDurationMs += s.durationMs; durationCount++; }
      if (s.promptCount === 1) { singlePromptSessions++; }
      if (s.activityRatio !== null && s.activityRatio !== undefined) {
        totalActiveRatio += s.activityRatio;
        activeRatioCount++;
      }
    }
    const n = sessions.length;
    const efficiency: EfficiencyStats = {
      avgTokensPerPrompt:      totalPrompts > 0 ? Math.round(totalTokens   / totalPrompts) : 0,
      avgToolCallsPerSession:  n > 0             ? Math.round((totalToolCalls / n) * 10) / 10 : 0,
      avgSessionDurationMin:   durationCount > 0 ? Math.round((totalDurationMs / durationCount / 60000) * 10) / 10 : 0,
      firstTurnResolutionRate: n > 0             ? Math.round((singlePromptSessions / n) * 1000) / 10 : 0,
      avgActiveRatio:          activeRatioCount > 0 ? Math.round((totalActiveRatio / activeRatioCount) * 10) / 10 : 0,
    };

    // Recent tool calls (up to 60, newest first)
    type TcEntry = { tool: string; input: Record<string, unknown>; sessionId: string; sessionDate: number; timestamp: number };
    const allCalls: TcEntry[] = [];
    for (const s of sessions) {
      for (const call of s.digest.recentToolCalls) {
        allCalls.push({ ...call, sessionId: s.id, sessionDate: s.startTime });
      }
    }
    allCalls.sort((a, b) => b.timestamp - a.timestamp);
    const recentToolCalls = allCalls.slice(0, 60);

    // Weekly stats (last 7 days)
    const weekAgo = now - 7 * dayMs;
    const weeklySessions = sessions.filter(s => s.startTime >= weekAgo);
    const weeklyDailyBreakdown: { date: string; tokens: number; costUsd: number; sessions: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const dayStart = now - (i + 1) * dayMs;
      const dayEnd   = now - i * dayMs;
      const d = new Date(dayStart);
      const dateStr = `${d.getMonth() + 1}/${d.getDate()}`;
      let tokens = 0; let costUsd = 0; let sessionsCount = 0;
      for (const s of sessions) {
        if (s.startTime >= dayStart && s.startTime < dayEnd) {
          tokens += s.totalTokens;
          costUsd += this.getSessionTotalCost(s);
          sessionsCount++;
        }
      }
      weeklyDailyBreakdown.push({ date: dateStr, tokens, costUsd, sessions: sessionsCount });
    }
    const weeklyStats = {
      sessions: weeklySessions.length,
      tokens: weeklySessions.reduce((sum, s) => sum + s.totalTokens, 0),
      costUsd: weeklySessions.reduce((sum, s) => sum + this.getSessionTotalCost(s), 0),
      dailyBreakdown: weeklyDailyBreakdown,
    };

    return { usageOverTime, toolUsage, promptPatterns, efficiency, recentToolCalls, weeklyStats };
  }

  getProjectFiles(projectId: string): {
    file: string; fullPath: string; type: 'created' | 'modified' | 'both'; editCount: number; lastTouched: number;
  }[] {
    const sessions = this.getSessions(projectId);
    const map = new Map<string, { file: string; fullPath: string; created: boolean; modified: boolean; editCount: number; lastTouched: number }>();

    for (const s of sessions) {
      for (const fp of s.filesModified) {
        const isCreated = s.filesCreated?.includes(fp) ?? false;
        const existing  = map.get(fp);
        if (existing) {
          existing.editCount++;
          if (s.startTime > existing.lastTouched) { existing.lastTouched = s.startTime; }
          if (isCreated) { existing.created = true; } else { existing.modified = true; }
        } else {
          map.set(fp, { file: path.basename(fp), fullPath: fp, created: isCreated, modified: !isCreated, editCount: 1, lastTouched: s.startTime });
        }
      }
    }

    return Array.from(map.values())
      .sort((a, b) => b.editCount - a.editCount)
      .map(({ file, fullPath, created, modified, editCount, lastTouched }) => ({
        file, fullPath,
        type: (created && modified ? 'both' : created ? 'created' : 'modified') as 'created' | 'modified' | 'both',
        editCount, lastTouched,
      }));
  }

  getProductivityByHour(): ProductivityHour[] {
    const hourMap: Map<number, { toolCalls: number; filesModified: number; sessionCount: number }> = new Map();

    for (let h = 0; h < 24; h++) {
      hourMap.set(h, { toolCalls: 0, filesModified: 0, sessionCount: 0 });
    }

    for (const [, sessions] of this.sessions) {
      for (const session of sessions) {
        if (!session.startTime) { continue; }
        const hour = new Date(session.startTime).getHours();
        const entry = hourMap.get(hour)!;
        entry.sessionCount++;
        entry.toolCalls += session.toolCallCount;
        entry.filesModified += session.filesModified.length;
      }
    }

    return Array.from(hourMap.entries()).map(([hour, { toolCalls, filesModified, sessionCount }]) => ({
      hour,
      avgToolCalls: sessionCount > 0 ? Math.round((toolCalls / sessionCount) * 10) / 10 : 0,
      avgFilesModified: sessionCount > 0 ? Math.round((filesModified / sessionCount) * 10) / 10 : 0,
      sessionCount,
    }));
  }
}
