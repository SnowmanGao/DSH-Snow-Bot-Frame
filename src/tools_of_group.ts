// =====================================================================
//  tools_of_group.ts —— 群资料查询（qqtool_get_group_info）
//
//  按 view 读取当前群的成员、公告、精华、群文件目录。四个视图都先翻页拉全
//  量（Tulpa 返回的聚合数据——成员角色分布、公告日期跨度、目录树的每目录
//  count/size——都依赖全量数据才准确），再按 verbose 参数就地净化输出。
//
//  数据源与字段（已读 Tulpa 0.5.7 源码核实）：
//   - members：read_qq_group(view='members') → items[]{user_id,name,role}、
//     count(全量)、has_more、next_offset。name 已是 card‖nickname 三选一。
//   - announcement/essence：get_group_knowledge({group_id,types}) →
//     sources[]（注意不是 entries）、has_more、next_offset、refresh。
//     每条含 time(展示串)、publisher、content、image_count、id、
//     canonical_message_id(仅精华，可能为 null)、timestamp(毫秒，可能 null)。
//   - files：read_qq_group(view='files') → files[]、match_count、has_more、
//     budget_limited。每条含 filename/extension/size/folder/sender/timestamp/
//     id/url(占位，不下载)。
// =====================================================================

import { FAILED_TIPS } from './bridge/qqbot_prefs.js';
import { TulpaConversation } from './bridge/tulpa_conversation.js';
import type { McpClient, TulpaMcp } from './bridge/tulpa_mcp.js';
import type { ToolDef } from './common/dsh_types.js';
import { hydrateParameters, type ParamDef } from './common/tools_def_utils.js';
import type { ResolvedGroup } from './group_resolver.js';
import { toolPrompts } from './prompt.js';


// ---------- 视图与净化后的条目类型 ----------

type GroupView = 'members' | 'announcement' | 'essence' | 'files';

interface MemberItem {
  user_id: string;
  name: string;
  role: string;
}

interface KnowledgeItem {
  time: string;          // 展示时间串（可能为「原消息时间未知…」提示）
  publisher: string;
  content: string;
  image_count: number;
  id: number;
  canonical_message_id?: number; // 仅精华有值，公告恒缺省
}

interface FileItem {
  filename: string;
  extension: string;
  size: number | null;
  folder: string;
  sender: string;
  timestamp: number | null;
  id: number;
  url: string;           // /api/artifacts/{id}/content，占位，不下载
}


// ---------- 就地字段净化 ----------

// 数字兜底：DSH 会对工具返回值做 snapshotJsonValue（lossless JSON 快照），
// 任何 NaN / Infinity / undefined / -0 都会直接抛 "value is not lossless JSON"。
// 因此所有 Number() 转换必须收敛到有限数；非有限数一律归 0，保证输出永远
// 是 lossless JSON（0 是合法 JSON number，宁可语义兜底也不让工具整个报错）。
function toInt(x: unknown): number {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

function purifyMember(item: Record<string, unknown>): MemberItem {
  return {
    user_id: String(item.user_id ?? ''),
    name: String(item.name ?? ''),
    role: String(item.role ?? 'unknown') || 'unknown',
  };
}

function purifyKnowledge(item: Record<string, unknown>): KnowledgeItem {
  const out: KnowledgeItem = {
    time: String(item.time ?? ''),
    publisher: String(item.publisher ?? ''),
    content: String(item.content ?? ''),
    image_count: toInt(item.image_count),
    id: toInt(item.id),
  };
  if (item.canonical_message_id !== null && item.canonical_message_id !== undefined) {
    out.canonical_message_id = toInt(item.canonical_message_id);
  }
  return out;
}

function purifyFile(item: Record<string, unknown>): FileItem {
  const size = item.size === null || item.size === undefined ? null : Number(item.size);
  const timestamp = item.timestamp === null || item.timestamp === undefined ? null : Number(item.timestamp);
  return {
    filename: String(item.filename ?? ''),
    extension: String(item.extension ?? ''),
    size: Number.isFinite(size) ? size : null,
    folder: String(item.folder ?? '/') || '/',
    sender: String(item.sender ?? ''),
    timestamp: Number.isFinite(timestamp) ? timestamp : null,
    id: toInt(item.id),
    url: String(item.url ?? ''),
  };
}


// ---------- 通用小工具 ----------

// 毫秒时间戳 → 北京时间字符串（无时区后缀）。
function formatBeijingTime(ms: number): string {
  const d = new Date(ms + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function formatSize(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

// 角色分布：owner/admin/member 计数（未识别归 unknown）。
function rolesOf(members: MemberItem[]): Record<string, number> {
  const r: Record<string, number> = {};
  for (const m of members) {
    const role = m.role || 'unknown';
    r[role] = (r[role] ?? 0) + 1;
  }
  return r;
}

// 日期跨度：从各条 timestamp（毫秒）取 min/max，排除 null 与「原消息时间未知」。
function buildSpan(timestamps: Array<number | null>): { from: string; to: string; } | null {
  const valid = timestamps.filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t > 0);
  if (!valid.length) return null;
  return { from: formatBeijingTime(Math.min(...valid)), to: formatBeijingTime(Math.max(...valid)) };
}

// 256 字符规则（仅公告/精华正文）：按 Array.from 累加 content，超了截断当前条
// 并置 truncated=true、后续条不返回。
function capContent(entries: KnowledgeItem[], maxChars: number): { list: KnowledgeItem[]; truncated: boolean; } {
  const list: KnowledgeItem[] = [];
  let used = 0;
  for (const e of entries) {
    const chars = Array.from(e.content);
    if (used + chars.length > maxChars) {
      const remain = Math.max(0, maxChars - used);
      list.push({ ...e, content: chars.slice(0, remain).join('') + '…' });
      return { list, truncated: true };
    }
    used += chars.length;
    list.push(e);
  }
  return { list, truncated: false };
}


// ---------- 群文件目录树 ----------

interface DirNode {
  name: string;
  dirs: Map<string, DirNode>;
  files: FileItem[];
  count: number; // 递归文件数
  size: number;  // 递归字节数（未知大小的不计入）
}

function buildTree(files: FileItem[]): DirNode {
  const root: DirNode = { name: '/', dirs: new Map(), files: [], count: 0, size: 0 };
  for (const f of files) {
    const parts = f.folder.split('/').filter((s) => s.length > 0);
    let node = root;
    for (const p of parts) {
      if (!node.dirs.has(p)) node.dirs.set(p, { name: p, dirs: new Map(), files: [], count: 0, size: 0 });
      node = node.dirs.get(p)!;
    }
    node.files.push(f);
  }
  (function aggregate(node: DirNode): void {
    let count = node.files.length;
    let size = 0;
    for (const f of node.files) if (f.size !== null) size += f.size;
    for (const d of node.dirs.values()) {
      aggregate(d);
      count += d.count;
      size += d.size;
    }
    node.count = count;
    node.size = size;
  })(root);
  return root;
}

// 渲染目录树：目录在前、按名排序；每层前 perDir 项、其余折叠成 …(+M)。
// 整棵树设字符上限，超了截断并标记。
function renderTree(root: DirNode, perDir: number, charCap: number): { text: string; truncated: boolean; } {
  const lines: string[] = [];

  function emit(node: DirNode, selfLine: string, childIndent: string): void {
    lines.push(selfLine);
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    const files = [...node.files].sort((a, b) => a.filename.localeCompare(b.filename));
    const children: Array<{ name: string; dir?: DirNode; file?: FileItem; }> = [
      ...dirs.map((d) => ({ name: d.name + '/', dir: d })),
      ...files.map((f) => ({ name: f.filename, file: f })),
    ];
    const shown = children.slice(0, perDir);
    const hidden = children.length - shown.length;
    for (let i = 0; i < shown.length; i++) {
      const c = shown[i];
      const isLast = i === shown.length - 1 && hidden === 0;
      const branch = isLast ? '└─ ' : '├─ ';
      const subIndent = childIndent + (isLast ? '   ' : '│  ');
      if (c.dir) {
        emit(c.dir, childIndent + branch + c.name + `  (${c.dir.count} 个, ${formatSize(c.dir.size)})`, subIndent);
      } else {
        lines.push(childIndent + branch + c.name + `  (${formatSize(c.file!.size)})`);
      }
    }
    if (hidden > 0) lines.push(childIndent + `… (+${hidden})`);
  }

  emit(root, `/  (${root.count} 个, ${formatSize(root.size)})`, '');

  let text = lines.join('\n');
  const truncated = text.length > charCap;
  if (truncated) text = text.slice(0, charCap) + '\n…(树已按字符上限截断)';
  return { text, truncated };
}


// =====================================================================
//  GroupInfoUtil —— 群资料读取（继承 TulpaConversation 的 scope 授权）
// =====================================================================

class GroupInfoUtil extends TulpaConversation {
  constructor(
    t: McpClient,
    binding: { platform?: string; conversation_id: string; },
    private groupId: string,
  ) {
    super(t, binding);
    if (!groupId) throw new Error('Group id required');
  }

  async getGroupInfo(args: { view: string; verbose?: boolean; }) {
    const view = args.view as GroupView;
    if (!VIEWS.includes(view)) throw new Error(`未知 view：${view}（应为 members / announcement / essence / files）`);
    const verbose = args.verbose === true;
    await this.scope();
    if (view === 'members') return this.members(verbose);
    if (view === 'announcement') return this.knowledge(['notice'], verbose, 'announcement');
    if (view === 'essence') return this.knowledge(['essence'], verbose, 'essence');
    return this.files(verbose);
  }

  // ---- 翻页拉全量成员（count 与角色分布依赖全量） ----
  private async fetchAllMembers(): Promise<{ items: Record<string, unknown>[]; count: number; error?: string; }> {
    const items: Record<string, unknown>[] = [];
    let offset = 0;
    let count = 0;
    for (let page = 0; page < 200; page++) {
      const r = await this.t.call('read_qq_group', { conversation_id: this.conversation, view: 'members', offset, limit: 30 });
      if (r?.error) return { items, count, error: String(r.error) };
      const arr: unknown[] = Array.isArray(r?.items) ? r.items : [];
      items.push(...(arr as Record<string, unknown>[]));
      count = toInt(r?.count ?? items.length);
      if (!r?.has_more) break;
      offset = Number(r?.next_offset ?? offset + arr.length);
      if (!arr.length || offset >= count) break;
    }
    return { items, count };
  }

  // ---- 翻页拉全量公告/精华 ----
  private async fetchAllKnowledge(types: string[]): Promise<{ entries: Record<string, unknown>[]; refresh: unknown; errors: string[]; }> {
    const entries: Record<string, unknown>[] = [];
    const errors: string[] = [];
    let offset = 0;
    let refresh: unknown;
    for (let page = 0; page < 50; page++) {
      const r = await this.t.call('get_group_knowledge', { group_id: this.groupId, types, offset, limit: 20 });
      if (r?.error) { errors.push(String(r.error)); break; }
      const arr: unknown[] = Array.isArray(r?.sources) ? r.sources : [];
      entries.push(...(arr as Record<string, unknown>[]));
      if (r?.refresh !== undefined) refresh = r.refresh;
      if (!r?.has_more) break;
      offset = Number(r?.next_offset ?? offset + arr.length);
      if (!arr.length) break;
    }
    // 刷新失败：refresh 可能含 per-kind 的 error，明确写进 note，不静默。
    if (refresh && typeof refresh === 'object' && !Array.isArray(refresh)) {
      const errs = Object.values(refresh as Record<string, unknown>)
        .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object' && !!(v as Record<string, unknown>).error)
        .map((v) => String(v.error));
      if (errs.length) errors.push('刷新部分失败：' + errs.join('；'));
    }
    return { entries, refresh, errors };
  }

  // ---- 翻页拉全量群文件 ----
  private async fetchAllFiles(): Promise<{ files: Record<string, unknown>[]; count: number; budgetLimited: boolean; error?: string; }> {
    const files: Record<string, unknown>[] = [];
    let offset = 0;
    let count = 0;
    let budgetLimited = false;
    for (let page = 0; page < 100; page++) {
      const r = await this.t.call('read_qq_group', { conversation_id: this.conversation, view: 'files', offset, limit: 30 });
      if (r?.error) return { files, count, budgetLimited, error: String(r.error) };
      const arr: unknown[] = Array.isArray(r?.files) ? r.files : [];
      files.push(...(arr as Record<string, unknown>[]));
      count = toInt(r?.match_count ?? files.length);
      if (r?.budget_limited) budgetLimited = true;
      if (!r?.has_more || budgetLimited) break;
      offset = Number(r?.next_offset ?? offset + arr.length);
      if (!arr.length) break;
    }
    return { files, count, budgetLimited };
  }

  // ---- 各视图输出 ----
  private async members(verbose: boolean) {
    const { items, count, error } = await this.fetchAllMembers();
    if (error) return { view: 'members', count: 0, roles: {}, preview: [], truncated: false, note: error };
    const members = items.map(purifyMember);
    const roles = rolesOf(members);
    if (verbose) {
      const out: Record<string, unknown> = { view: 'members', count, roles, members };
      if (members.length < count) out.note = `仅取回 ${members.length} 名成员（总数 ${count}），可能被限流截断`;
      return out;
    }
    const out: Record<string, unknown> = {
      view: 'members', count, roles,
      preview: members.slice(0, 8),
      truncated: count > 8,
    };
    if (members.length < count) out.note = `仅取回 ${members.length} 名成员（总数 ${count}），可能被限流截断`;
    return out;
  }

  private async knowledge(types: string[], verbose: boolean, view: 'announcement' | 'essence') {
    const { entries, errors } = await this.fetchAllKnowledge(types);
    const purified = entries.map(purifyKnowledge);
    const count = purified.length;
    const span = buildSpan(entries.map((e) => e.timestamp as number | null));
    const note = errors.length ? errors.join('；') : undefined;
    if (verbose) {
      const out: Record<string, unknown> = { view, count, span, entries: purified, truncated: false };
      if (note) out.note = note;
      return out;
    }
    const { list, truncated: contentTruncated } = capContent(purified.slice(0, 3), 256);
    const out: Record<string, unknown> = {
      view, count, span,
      preview: list,
      truncated: count > 3 || contentTruncated,
    };
    if (note) out.note = note;
    return out;
  }

  private async files(verbose: boolean) {
    const { files, count, budgetLimited, error } = await this.fetchAllFiles();
    if (error) return { view: 'files', count: 0, tree: '', note: `读取失败：${error}`, truncated: false };
    const purified = files.map(purifyFile);
    const { text: tree, truncated: treeTruncated } = renderTree(
      buildTree(purified),
      verbose ? Number.MAX_SAFE_INTEGER : 8,
      verbose ? 20000 : 2000,
    );
    // 返回 object（DSH 要求工具返回值必须是 object），目录树文本由 output.render
    // 负责渲染成多行纯文本。files 数组（含 id/url）暂不随返回值输出——目录树已够
    // 浏览，后续 qqtool_download_file 需要 file_id 时再单独取/返回。
    const notes: string[] = [];
    if (budgetLimited) notes.push('文件目录超过本轮预算，仅返回部分');
    if (purified.length < count) notes.push(`仅取回 ${purified.length} 个文件（总数 ${count}）`);
    const note = notes.join('；');
    const out: Record<string, unknown> = {
      view: 'files',
      count,
      tree,
      truncated: purified.length < count || treeTruncated,
    };
    // note 为空时不要带显式 undefined 值（DSH 会把它判成非 lossless JSON）
    if (note) out.note = note;
    return out;
  }
}


// =====================================================================
//  工具注册
// =====================================================================

const VIEWS: GroupView[] = ['members', 'announcement', 'essence', 'files'];

function createGroupInfoTools(
  mcp: TulpaMcp,
  getOpenid: () => string | undefined,
  resolveGroup: (openid: string) => Promise<ResolvedGroup | undefined>,
): ToolDef[] {
  // files 视图：execute 返回 object（含 tree 字符串），render 里把它渲染成
  // 多行纯文本（元信息 + 目录树），避免换行/树杈字符在 JSON 字符串里被转义。
  // 其余视图返回 JSON 对象，走 JSON.stringify。
  const output = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args: unknown, value: unknown) => {
      const v = value as Record<string, unknown>;
      if (v && v.view === 'files' && typeof v.tree === 'string') {
        const lines: string[] = [`群文件目录：共 ${v.count} 个文件`];
        if (typeof v.note === 'string' && v.note) lines.push(`注：${v.note}`);
        lines.push('');
        lines.push(v.tree || '(无文件)');
        return [{ type: 'text', text: lines.join('\n') }];
      }
      return [{ type: 'text', text: JSON.stringify(value) }];
    },
  };

  const paramDefs: Record<string, ParamDef> = {
    view: { type: 'string', required: true },
    verbose: { type: 'boolean' },
  };

  const run = async (args: any) => {
    const openid = getOpenid();
    if (!openid) throw new Error(FAILED_TIPS);
    const group = await resolveGroup(openid);
    if (!group) throw new Error(FAILED_TIPS);
    const binding = { platform: 'qq', conversation_id: group.conversationId };
    return mcp.use(async (t) => {
      const g = new GroupInfoUtil(t, binding, group.groupId);
      return g.getGroupInfo(args);
    });
  };

  return [{
    name: 'qqtool_get_group_info',
    description: toolPrompts.qqtool_get_group_info.description,
    parameters: hydrateParameters(toolPrompts.qqtool_get_group_info.parameters, paramDefs),
    output,
    async execute(args: any) { return run(args); },
  }];
}


export { createGroupInfoTools, GroupInfoUtil };
