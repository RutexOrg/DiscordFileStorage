import { Readable } from "stream";
export interface IDiscordAttachment { id: string; name?: string; filename: string; size: number; url: string; }
export interface IDiscordMessage { id: string; content: string; attachments: { size: number; first(): IDiscordAttachment | undefined; }; editedTimestamp: number | null; edit: (options: { content?: string; files?: Array<{ attachment: Buffer | Uint8Array; name: string }> }) => Promise<IDiscordMessage>; }
export interface IDiscordTextChannel { id: string; type: number; name: string; send: (options: any) => Promise<any>; messages: { fetch: (options?: any) => Promise<any>; delete: (messageId?: any) => Promise<any>; }; }
export interface IDiscordGuild { id: string; name: string; available: boolean; channels: { cache: Map<string, any>; fetch: () => Promise<any>; create: (options: { name: string; type: number }) => Promise<any>; }; }
export interface IDiscordRest { get: (route: any, options?: any) => Promise<any>; post: (route: any, options?: any) => Promise<any>; delete: (route: any, options?: any) => Promise<any>; patch: (route: any, body?: any, options?: any) => Promise<any>; }
export interface IDiscordClient { token: string | null; isReady: () => boolean; login: (token: string) => Promise<any>; destroy: () => Promise<void>; on: (event: string, listener: (...args: any[]) => void) => this; off: (event: string, listener: (...args: any[]) => void) => this; once: (event: string, listener: (...args: any[]) => void) => this; guilds: { cache: Map<string, any> }; channels: { fetch: (id: string) => Promise<any> }; rest: IDiscordRest; }

function sleep(ms: number) { return new Promise<void>((r) => setTimeout(r, ms)); }
function toBody(body: unknown): any {
  if (body === undefined || body === null) return undefined;
  if (body instanceof Readable) return Readable.toWeb(body);
  if (body instanceof ReadableStream) return body;
  if (body instanceof FormData) return body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === "string") return body;
  return JSON.stringify(body);
}

export class MinimalDiscordClient implements IDiscordClient {
  public token = "";
  private ready = false;
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  public readonly guilds = { cache: new Map<string, IDiscordGuild>() };
  public readonly channels = { fetch: async (id: string) => this.fetchChannel(id) };
  public readonly rest: IDiscordRest;
  private readonly baseUrl = "https://discord.com/api/v10";

  constructor() {
    this.rest = {
      get: (route) => this.request("GET", route),
      post: (route, options) => this.request("POST", route, options),
      delete: async (route) => { await this.request("DELETE", route); },
      patch: (route, body) => this.request("PATCH", route, { body }),
    };
  }

  public isReady() { return this.ready; }
  public on(event: string, listener: (...args: any[]) => void) { if (!this.listeners.has(event)) this.listeners.set(event, new Set()); this.listeners.get(event)!.add(listener); return this; }
  public off(event: string, listener: (...args: any[]) => void) { this.listeners.get(event)?.delete(listener); return this; }
  public once(event: string, listener: (...args: any[]) => void) { const wrapped = (...args: any[]) => { this.off(event, wrapped); listener(...args); }; return this.on(event, wrapped); }
  private emit(event: string, ...args: any[]) { for (const l of this.listeners.get(event) ?? []) try { l(...args); } catch {} }

  public async login(token: string) {
    this.token = token;
    const guilds = await this.request("GET", "/users/@me/guilds");
    for (const guild of guilds ?? []) this.guilds.cache.set(guild.id, await this.loadGuild(guild.id, guild.name));
    this.ready = true;
    this.emit("ready");
  }
  
  public async destroy() { this.ready = false; this.guilds.cache.clear(); }

  private async loadGuild(id: string, name?: string): Promise<IDiscordGuild> {
    const channels = new Map<string, IDiscordTextChannel>();
    const guild: IDiscordGuild = {
      id, name: name ?? id, available: true,
      channels: {
        cache: channels,
        fetch: async () => {
          const list = await this.request("GET", `/guilds/${id}/channels`);
          channels.clear();
          for (const ch of list ?? []) if (ch.type === 0) channels.set(ch.id, this.wrapChannel(ch));
        },
        create: async (options) => {
          const ch = await this.request("POST", `/guilds/${id}/channels`, { body: options });
          const wrapped = this.wrapChannel(ch);
          channels.set(wrapped.id, wrapped);
          return wrapped;
        },
      },
    };
    await guild.channels.fetch();
    return guild;
  }

  private wrapChannel(raw: any): IDiscordTextChannel {
    const id = raw.id;
    return {
      id, type: raw.type ?? 0, name: raw.name ?? id,
      send: async (options: any) => {
        const form = new FormData();
        if (options?.content) form.append("payload_json", JSON.stringify({ content: options.content }));
        for (const file of options?.files ?? []) {
          form.append("files[0]", new Blob([file.attachment]), file.name);
        }
        const res = await this.rest.post(`/channels/${id}/messages`, { body: form });
        return this.wrapMessage({ ...res, channel_id: id, content: options?.content ?? "", attachments: res.attachments ?? [] });
      },
      messages: {
        fetch: async (options?: any) => this.fetchMessages(id, options),
        delete: async (messageId: string) => { await this.rest.delete(`/channels/${id}/messages/${messageId}`); },
      },
    };
  }

  private async fetchChannel(id: string): Promise<IDiscordTextChannel> {
    for (const guild of this.guilds.cache.values()) {
      const found = guild.channels.cache.get(id);
      if (found) return found;
    }
    const raw = await this.request("GET", `/channels/${id}`);
    return this.wrapChannel(raw);
  }

  private async fetchMessages(channelId: string, options?: any): Promise<any> {
    // discord.js accepts both fetch(id) and fetch({ message: id, force }) for a single message.
    // Missing the string form made fetchFilesChannelAttachmentUrl receive the *list* result
    // instead of a Message (and fail on `.attachments`).
    if (typeof options === "string") {
      const raw = await this.request("GET", `/channels/${channelId}/messages/${options}`);
      return this.wrapMessage(raw);
    }
    if (options && typeof options === "object" && "message" in options) {
      const raw = await this.request("GET", `/channels/${channelId}/messages/${options.message}`);
      return this.wrapMessage(raw);
    }
    const params = new URLSearchParams();
    if (options && typeof options === "object") {
      if (typeof options.limit === "number") params.set("limit", String(options.limit));
      if (typeof options.before === "string") params.set("before", options.before);
    }
    const query = params.toString();
    const list = await this.request("GET", `/channels/${channelId}/messages${query ? "?" + query : ""}`);
    const collection = new Map<string, IDiscordMessage>();
    for (const raw of list ?? []) collection.set(raw.id, this.wrapMessage(raw));
    (collection as any).first = () => collection.values().next().value;
    return collection;
  }

  private wrapMessage(raw: any): IDiscordMessage {
    const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
    const wrapped = attachments.map((a: any) => ({ id: a.id ?? "", name: a.name ?? a.filename ?? "", filename: a.filename ?? a.name ?? "", size: a.size ?? 0, url: a.url ?? "" }));
    const message: IDiscordMessage = {
      id: raw.id,
      content: raw.content ?? "",
      attachments: { size: wrapped.length, first: () => wrapped[0] },
      editedTimestamp: raw.edited_timestamp ? Date.parse(raw.edited_timestamp) : null,
      edit: async (options) => {
        let body: unknown = options;
        const files: Array<{ attachment: Buffer | Uint8Array; name: string }> = Array.isArray(options?.files) ? options.files : [];
        if (files.length > 0) {
          // Editing a message with files is a multipart request (same wire shape as sending):
          // endpoint reject or ignore a JSON body with a `files` field, so the new index
          // attachment would never reach Discord.
          const form = new FormData();
          const payload: Record<string, unknown> = {};
          if (options.content !== undefined) payload.content = options.content;
          // Discord replaces the message's attachments with the ones listed here; new files use
          // their index in the multipart files array as the attachment id.
          payload.attachments = files.map((file, index) => ({ id: index, filename: file.name }));
          form.append("payload_json", JSON.stringify(payload));
          files.forEach((file, index) => form.append(`files[${index}]`, new Blob([Uint8Array.from(file.attachment)]), file.name));
          body = form;
        }
        const updated = await this.request("PATCH", `/channels/${raw.channel_id}/messages/${raw.id}`, { body });
        return this.wrapMessage(updated);
      },
    };
    return message;
  }

  private async request(method: string, route: string, options?: { body?: unknown; headers?: Record<string, string>; passThroughBody?: boolean }): Promise<any> {
    const url = route.startsWith("http") ? route : this.baseUrl + route;
    const headers: Record<string, string> = { Authorization: `Bot ${this.token}`, ...(options?.headers ?? {}) };
    let body: any;
    if (options?.body !== undefined) {
      const converted = toBody(options.body);
      body = converted;
      if (converted instanceof ReadableStream) {
        if (!headers["Content-Type"]) headers["Content-Type"] = "application/octet-stream";
      } else if (converted instanceof FormData) {
        // Let fetch set the multipart boundary.
      } else if (converted instanceof Buffer || converted instanceof Uint8Array) {
        if (!headers["Content-Type"]) headers["Content-Type"] = "application/octet-stream";
      } else if (typeof converted === "string") {
        if (!options.passThroughBody && !headers["Content-Type"]) {
          try { JSON.parse(converted); headers["Content-Type"] = "application/json"; } catch { headers["Content-Type"] = "text/plain"; }
        }
      }
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await fetch(url, { method, headers, body });
      if (response.status === 429) { const retryAfter = Number(response.headers.get("retry-after") ?? "1"); await sleep(Math.max(1, retryAfter) * 1000); continue; }
      if (response.status >= 500 && attempt < 4) { await sleep(250 * (attempt + 1)); continue; }
      if (!response.ok) { const text = await response.text().catch(() => ""); throw new Error(`Discord REST ${method} ${route} failed: ${response.status} ${text}`); }
      if (response.status === 204) return undefined;
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) return response.json();
      return response.text();
    }
    throw new Error(`Discord REST ${method} ${route} failed after retries`);
  }
}
