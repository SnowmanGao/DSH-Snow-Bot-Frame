// 运行时共享类型。宿主（DSH / cordis）内部结构不稳定，仅声明本插件用到的字段。
// （MCP 客户端接口 McpClient 见 bridge/tulpa_mcp.ts）

// 本插件注册到 agent 作用域的工具定义（松散结构）。
// name 必填，其余字段由 DSH 运行时消费，不收紧。
export interface ToolDef {
  name: string;
  description?: unknown;
  parameters?: unknown;
  output?: unknown;
  execute?: (...args: any[]) => any;
  [k: string]: unknown;
}

// 提示词组装对象（结构宽松，只关心 sections / tools）
export interface Assembly {
  sections?: { name: string; text?: unknown;[k: string]: unknown; }[];
  contexts?: { name: string; text?: unknown;[k: string]: unknown; }[];
  tools?: { name: string; description?: unknown; parameters?: unknown;[k: string]: unknown; }[];
  [k: string]: unknown;
}

// DSH Agent 对象
export interface Agent {
  id: string;
  session: {
    id: string;
    header?: { cwd?: string, [k: string]: unknown; };
    [k: string]: unknown;
  };
  ctx: {
    on(event: string, handler: (...args: any[]) => any, options?: { global?: boolean; [k: string]: unknown }): () => void;
    tools: {
      register(def: unknown): unknown;
      restrict?(filter: { allow?: string[]; deny?: string[] }): unknown;
      list?(): unknown[];
      has?(name: string): boolean;
      get?(name: string, agent?: unknown): unknown;
      [k: string]: unknown;
    };
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

// Cordis 插件上下文
export interface Ctx {
  on(event: string, handler: (...args: any[]) => any, options?: { global?: boolean; [k: string]: unknown }): () => void;
  get(name: string): any;
  // 可选注入服务（如 webServer）；deps 未就绪时回调不运行，就绪/替换时重跑
  inject?(names: string[], callback: (scoped: { [k: string]: any; effect?(fn: () => () => void, id?: string): void; }) => void): void;
  logger?: { info(...a: any[]): void; warn(...a: any[]): void; error(...a: any[]): void; };
  [k: string]: unknown;
}

export interface Ref<T> {
  get(): T;
}