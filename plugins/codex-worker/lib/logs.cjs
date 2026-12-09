"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Logs = void 0;
exports.parseQuota = parseQuota;
exports.quotaLabel = quotaLabel;
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const node_readline_1 = require("node:readline");
const buckets = ['5h', 'Week'];
const activeFor = 20 * 60_000;
const headSize = 64 * 1024;
const tailSize = 2 * 1024 * 1024;
function fields(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function parse(text) {
    try {
        return fields(JSON.parse(text));
    }
    catch {
        return undefined;
    }
}
const string = (value) => typeof value === 'string' ? value : '';
const number = (value) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const percent = (value) => Math.min(100, Math.max(0, Math.round(value)));
const short = (value) => value.split(/\r?\n/, 1)[0].trim().slice(0, 140);
const turnEnd = new Set(['task_complete', 'task_completed', 'turn_completed', 'turn_aborted', 'turn_failed']);
function parseQuota(input, observed) {
    const quota = {};
    const limits = fields(input);
    const id = limits?.limit_id ?? limits?.limitId;
    if (!limits || (id && id !== 'codex') || !Number.isFinite(observed))
        return quota;
    for (const [index, key] of ['primary', 'secondary'].entries()) {
        const limit = fields(limits[key]);
        const minutes = number(limit?.window_minutes ?? limit?.windowDurationMins);
        const bucket = minutes === 300 ? '5h' : minutes === 10080 ? 'Week' : minutes == null ? buckets[index] : undefined;
        const used = number(limit?.used_percent ?? limit?.usedPercent);
        if (!bucket || used === undefined)
            continue;
        const reset = number(limit?.resets_at ?? limit?.resetsAt);
        quota[bucket] = { used: percent(used), reset: reset && reset > 0 ? reset * 1000 : undefined, observed };
    }
    return quota;
}
function quotaLabel(quota, now) {
    if (!quota)
        return '—';
    const used = quota.used + '%';
    if (quota.reset === undefined)
        return used;
    if (quota.reset <= now)
        return '待更新';
    const minutes = Math.ceil((quota.reset - now) / 60_000);
    const rest = minutes % 60;
    const delay = minutes >= 1440 ? Math.floor(minutes / 1440) + 'd'
        : minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h' + (rest ? rest + 'm' : '');
    return used + ' (' + delay + ')';
}
class Session {
    offset = 0;
    native = false;
    model = '';
    activeTurn;
    sawTurn = false;
    context;
    quota = {};
    quotaSnapshot;
    source = '';
    cwd = '';
    sessionId = '';
    startedAt;
    finishedAt;
    totalTokens = 0;
    agentName = '';
    worker;
    pending = new Map();
    lastActivity;
    metadata(row) {
        const payload = fields(row.payload);
        if (!payload)
            return;
        if (row.type === 'session_meta') {
            const subagent = fields(payload.source)?.subagent;
            const spawn = fields(fields(subagent)?.thread_spawn);
            this.source = string(payload.source);
            this.cwd = string(payload.cwd);
            this.sessionId = string(payload.id);
            this.startedAt = Date.parse(string(row.timestamp)) || Date.parse(string(payload.timestamp)) || undefined;
            this.native = subagent !== undefined || this.source === 'subagent' || payload.thread_source === 'subagent';
            this.agentName = string(spawn?.agent_path).split('/').pop()
                || string(spawn?.agent_nickname) || string(payload.agent_role);
        }
        if (row.type === 'turn_context' && typeof payload.model === 'string')
            this.model = payload.model;
        if (this.source !== 'exec' || this.worker)
            return;
        const item = fields(payload.item);
        const content = item?.type === 'UserMessage' && Array.isArray(item.content) ? item.content : [];
        const prompt = payload.type === 'user_message' ? string(payload.message)
            : content.map(part => string(fields(part)?.text)).join('\n');
        const match = /^Codex Worker \[(default|luna|terra|sol)\]:[ \t]*([^\r\n]+)/.exec(prompt.trimStart());
        if (match)
            this.worker = { profile: match[1], title: short(match[2]) };
    }
    get isAgent() { return this.native || this.worker !== undefined; }
    turn(payload) {
        const type = string(payload.type);
        const turn = string(payload.turn_id);
        if (type === 'task_started' || type === 'turn_started') {
            this.sawTurn = true;
            this.activeTurn = turn;
            return true;
        }
        if (turnEnd.has(type)) {
            this.sawTurn = true;
            if (!turn || !this.activeTurn || turn === this.activeTurn)
                this.activeTurn = undefined;
        }
        return false;
    }
    ingest(row) {
        this.metadata(row);
        const timestamp = Date.parse(string(row.timestamp));
        if (row.type === 'event_msg' && turnEnd.has(string(fields(row.payload)?.type))) this.finishedAt = timestamp || this.finishedAt;
        const payload = fields(row.payload);
        if (!payload)
            return;
        const type = payload.type;
        if (row.type === 'event_msg') {
            if (type === 'token_count')
                this.usage(payload, Date.parse(string(row.timestamp)));
            if (this.turn(payload)) {
                this.pending.clear();
                this.lastActivity = undefined;
            }
            const item = fields(payload.item);
            if (type === 'context_compacted' || item?.type === 'ContextCompaction')
                this.context = undefined;
            if (item && (type === 'item_started' || type === 'item_completed')) {
                const command = item.type === 'CommandExecution';
                const detail = command ? short(string(item.command)) : this.changedPath(item.changes);
                if (detail && (command || item.type === 'FileChange')) {
                    this.record(string(item.id), { kind: command ? 'command' : 'edit', detail }, type === 'item_started');
                }
            }
        }
        if (row.type !== 'response_item')
            return;
        const id = string(payload.call_id);
        const name = payload.name;
        if ((type === 'function_call' || type === 'custom_tool_call') && id) {
            const args = parse(string(payload.arguments));
            const cmd = name === 'exec_command' || name === 'shell' || name === 'shell_command';
            if (cmd && args?.cmd)
                this.record(id, { kind: 'command', detail: short(string(args.cmd)) }, true);
            if (name === 'apply_patch') {
                const patch = string(payload.input) || string(args?.patch);
                const path = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(patch)?.[1];
                if (path)
                    this.record(id, { kind: 'edit', detail: this.displayPath(path) }, true);
            }
        }
        if (type === 'function_call_output' || type === 'custom_tool_call_output') {
            const activity = this.pending.get(id);
            if (activity)
                this.record(id, activity, false);
        }
    }
    record(id, activity, running) {
        if (running)
            this.pending.set(id, activity);
        else {
            this.pending.delete(id);
            this.lastActivity = activity;
        }
    }
    displayPath(path) {
        const local = this.cwd && (0, node_path_1.isAbsolute)(path) ? (0, node_path_1.relative)(this.cwd, path) : path;
        return short(local && !local.startsWith('../') ? local : path);
    }
    changedPath(changes) {
        const path = Array.isArray(changes) ? string(fields(changes[0])?.path) : Object.keys(fields(changes) ?? {})[0];
        return path ? this.displayPath(path) : '';
    }
    usage(payload, observed) {
        const info = fields(payload.info);
        const used = number(fields(info?.last_token_usage)?.total_tokens);
        const total = number(fields(info?.total_token_usage)?.total_tokens);
        if (total !== undefined) this.totalTokens = total; else if (used !== undefined) this.totalTokens += used;
        const window = number(info?.model_context_window);
        if (used !== undefined && used >= 0 && window && window > 0)
            this.context = percent(100 * used / window);
        const limits = fields(payload.rate_limits);
        const id = limits?.limit_id ?? limits?.limitId;
        if (limits && (!id || id === 'codex') && Number.isFinite(observed)
            && (!this.quotaSnapshot || this.quotaSnapshot.observed <= observed)) {
            const parsed = parseQuota(limits, observed);
            if (Object.keys(parsed).length > 0) {
                this.quota = parsed;
                this.quotaSnapshot = { quota: this.quota, planType: string(limits.plan_type ?? limits.planType), observed };
            }
        }
    }
    agent() {
        if (this.activeTurn === undefined || !this.isAgent)
            return;
        const family = /(?:^|-)(luna|terra|sol)(?:-|$)/.exec(this.model)?.[1];
        const running = Array.from(this.pending.values()).at(-1);
        const activity = running ?? this.lastActivity;
        const label = activity?.kind === 'edit' ? (running ? '📝 Editing' : '📝 Last edit')
            : (running ? '⚙️ Running' : '⚙️ Last command');
        return {
            sessionId: this.sessionId, cwd: this.cwd, startedAt: this.startedAt, totalTokens: this.totalTokens, isWorker: Boolean(this.worker),
            profile: this.worker?.profile || family || this.model || 'Codex',
            model: this.model,
            title: this.worker?.title || short(this.agentName) || '子代理',
            context: this.context,
            activity: activity ? label + ': ' + activity.detail : '处理中…'
        };
    }
}
async function readRange(file, start, end) {
    const buffer = Buffer.alloc(end - start);
    let offset = 0;
    while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
        if (!bytesRead)
            break;
        offset += bytesRead;
    }
    return buffer.subarray(0, offset);
}
function lines(buffer, start, skipFirst, ingest) {
    const last = buffer.lastIndexOf(10);
    if (last === -1)
        return start;
    const first = skipFirst ? buffer.indexOf(10) + 1 : 0;
    for (const line of buffer.subarray(first, last + 1).toString('utf8').split('\n')) {
        if (!line)
            continue;
        const row = parse(line);
        if (row)
            ingest(row);
    }
    return start + last + 1;
}
class Logs {
    cache = new Map();
    home;
    constructor(home) { this.home = home; }
    async read(path, size, mtime, inode, active) {
        const old = this.cache.get(path);
        if (old?.size === size && old.mtime === mtime && old.inode === inode)
            return old.session;
        const file = await (0, promises_1.open)(path, 'r');
        try {
            const append = old && old.inode === inode && old.size < size && size - old.session.offset <= tailSize;
            const session = append ? old.session : new Session();
            const start = append ? session.offset : Math.max(0, size - tailSize);
            if (!append && start > 0) {
                lines(await readRange(file, 0, Math.min(size, headSize)), 0, false, row => session.metadata(row));
            }
            const previous = start > 0 ? await readRange(file, start - 1, start) : undefined;
            const buffer = await readRange(file, start, size);
            session.offset = lines(buffer, start, Boolean(previous && previous[0] !== 10), row => session.ingest(row));
            if (!append && active && start > 0 && session.isAgent && !session.sawTurn) {
                await this.recoverTurn(file, Math.min(size, start + headSize), session);
            }
            this.cache.set(path, { size, mtime, inode, session });
            return session;
        }
        finally {
            await file.close();
        }
    }
    async recoverTurn(file, end, session) {
        const input = file.createReadStream({ start: 0, end: end - 1, autoClose: false });
        const records = (0, node_readline_1.createInterface)({ input, crlfDelay: Infinity });
        for await (const line of records) {
            if (!/task_started|task_complete|turn_started|turn_completed|turn_aborted|turn_failed/.test(line))
                continue;
            const row = parse(line);
            const payload = row?.type === 'event_msg' ? fields(row.payload) : undefined;
            if (payload)
                session.turn(payload);
        }
    }
    async scan(now = Date.now()) {
        const snapshot = { quota: {}, planType: '', agents: [], recentWorkers: [], unreadable: false };
        const files = (await Promise.all(['sessions', 'archived_sessions'].map(async (folder) => {
            const directory = (0, node_path_1.join)(this.home, folder);
            try {
                const entries = await (0, promises_1.readdir)(directory, { recursive: true, withFileTypes: true });
                return (await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
                    .map(async (entry) => {
                    const path = (0, node_path_1.join)(entry.parentPath, entry.name);
                    try {
                        return { path, stats: await (0, promises_1.stat)(path), archived: folder === 'archived_sessions' };
                    }
                    catch (error) {
                        if (error.code !== 'ENOENT')
                            snapshot.unreadable = true;
                        return undefined;
                    }
                }))).filter(file => file !== undefined);
            }
            catch (error) {
                if (error.code !== 'ENOENT')
                    snapshot.unreadable = true;
                return [];
            }
        }))).flat().sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
        const seen = new Set();
        let latestQuota;
        for (const { path, stats, archived } of files) {
            const active = !archived && now - stats.mtimeMs < activeFor;
            const haveRecentQuota = latestQuota && latestQuota.observed >= stats.mtimeMs;
            if (!active && haveRecentQuota && snapshot.recentWorkers.length >= 80)
                continue;
            seen.add(path);
            try {
                const log = await this.read(path, stats.size, stats.mtimeMs, stats.ino, active);
                const agent = active ? log.agent() : undefined;
                if (agent)
                    snapshot.agents.push({ ...agent, updatedAt: stats.mtimeMs });
                else if (log.isAgent && log.activeTurn === undefined && (log.finishedAt || archived) && snapshot.recentWorkers.length < 80) {
                    const end = log.finishedAt || stats.mtimeMs;
                    snapshot.recentWorkers.push({ isWorker: Boolean(log.worker), sessionId: log.sessionId, cwd: log.cwd, profile: log.worker?.profile || log.model || 'Codex', model: log.model, title: log.worker?.title || short(log.agentName) || '子代理', context: log.context, totalTokens: log.totalTokens, startedAt: log.startedAt, finishedAt: end, elapsedSec: log.startedAt ? Math.max(0, (end - log.startedAt) / 1000) : undefined });
                }
                if (log.quotaSnapshot && (!latestQuota || log.quotaSnapshot.observed > latestQuota.observed)) {
                    latestQuota = log.quotaSnapshot;
                    snapshot.quota = latestQuota.quota;
                    snapshot.planType = latestQuota.planType;
                }
            }
            catch (error) {
                if (error.code !== 'ENOENT')
                    snapshot.unreadable = true;
                this.cache.delete(path);
            }
        }
        for (const path of this.cache.keys())
            if (!seen.has(path))
                this.cache.delete(path);
        return snapshot;
    }
}
exports.Logs = Logs;
