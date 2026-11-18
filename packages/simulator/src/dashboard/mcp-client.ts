import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface ToolInfo { name: string; title?: string; description?: string; inputSchema: unknown }

/** Thin, self-healing MCP client used by the dashboard's Audit page (the same endpoint an AI assistant would use). */
export class AuditMcp {
  private client?: Client;
  private connecting?: Promise<Client>;
  instructions = "";
  constructor(private url: string, private key: string) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const c = new Client({ name: "compliance-dashboard", version: "0.1.0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${this.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${this.key}` } } }));
      this.instructions = c.getInstructions() ?? "";
      this.client = c;
      return c;
    })().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  async tools(): Promise<ToolInfo[]> {
    const c = await this.connect();
    return (await c.listTools()).tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema }));
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: unknown; ms: number; chars: number }> {
    const t0 = Date.now();
    try {
      const c = await this.connect();
      const r = await c.callTool({ name, arguments: args });
      const text = (r.content as { type: string; text: string }[]).map((x) => x.text).join("");
      let data: unknown = text;
      try { data = JSON.parse(text); } catch { /* keep text */ }
      return { isError: !!r.isError, data, ms: Date.now() - t0, chars: text.length };
    } catch (e) {
      this.client = undefined; // reconnect next time
      return { isError: true, data: { error: { code: "mcp_unreachable", message: (e as Error).message } }, ms: Date.now() - t0, chars: 0 };
    }
  }
}
