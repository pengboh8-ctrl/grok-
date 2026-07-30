const { EventEmitter } = require("events");
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { grokHome } = require("./sessions");

const DEFAULT_MODEL = "grok-4.5";
const DEFAULT_BASE_URL = "https://app.yman.cc/v1";
const MAX_TOOL_OUTPUT = 12000;
const MAX_TOOL_INPUT_DISPLAY = 4000;
const MAX_HISTORY_TOOL_CONTENT = 4000;
const MAX_HISTORY_TOOL_ARGUMENTS = 3000;
const MAX_TOOL_ROUNDS = 96;
const MAX_FINAL_TOOL_CONTEXT = 24000;
const SUB2API_FETCH_RETRIES = 6;
const SUB2API_FETCH_RETRY_BASE_MS = 1500;
const SUB2API_FETCH_TIMEOUT_MS = 600000;
const SYSTEM_PROMPT =
  "You are running inside Grok Desktop on the user's Windows machine. You have local tools for system inspection, directory listing, file reading, file writing, and PowerShell execution. When the user asks about local files, the operating system, commands, installed software, or the current project, use the available tools instead of saying you cannot access the local machine. Keep responses concise and in Chinese unless asked otherwise.";

function normalizeBaseUrl(value) {
  return String(value || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function textFromBlocks(blocks) {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => {
      if (!block) return "";
      if (typeof block === "string") return block;
      if (block.type === "text" && typeof block.text === "string") return block.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function sessionDir(cwd, sessionId) {
  return path.join(grokHome(), "sessions", encodeURIComponent(cwd || process.cwd()), sessionId);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + "\n", "utf8");
}

function truncate(value, max = MAX_TOOL_OUTPUT) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}\n[truncated]` : text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeToolInput(value) {
  return truncate(value, MAX_TOOL_INPUT_DISPLAY);
}

function compactToolCalls(calls = []) {
  return (calls || []).map((call) => ({
    ...call,
    function: {
      ...(call.function || {}),
      arguments: truncate(call.function?.arguments || "", MAX_HISTORY_TOOL_ARGUMENTS),
    },
  }));
}

function toolTempDir() {
  const dir = path.join(os.tmpdir(), "grok-desktop-tools");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isRetryableFetchError(error) {
  const text = [
    error?.name,
    error?.message,
    error?.cause?.code,
    error?.cause?.message,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return (
    error?.name === "AbortError" ||
    text.includes("fetch failed") ||
    text.includes("terminated") ||
    text.includes("timeout") ||
    text.includes("econnreset") ||
    text.includes("etimedout") ||
    text.includes("eai_again") ||
    text.includes("socket")
  );
}

function formatFetchError(error, baseUrl) {
  const cause = [error?.cause?.code, error?.cause?.message].filter(Boolean).join(": ");
  const reason = cause || error?.message || String(error);
  if (error?.name === "AbortError") {
    return `连接 sub2api 超时，请稍后重试或检查接口地址：${baseUrl}`;
  }
  return `连接 sub2api 失败：${reason}；接口地址：${baseUrl}`;
}

function ensureInside(base, target) {
  const resolvedBase = path.resolve(base || process.cwd());
  const resolvedTarget = path.resolve(resolvedBase, target || ".");
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new Error(`path outside workspace: ${target}`);
  }
  return resolvedTarget;
}

function runPowerShell(command, cwd) {
  return new Promise((resolve) => {
    const scriptPath = path.join(toolTempDir(), `run-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    fs.writeFileSync(scriptPath, String(command || ""), "utf8");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { cwd, timeout: 120000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        fs.rmSync(scriptPath, { force: true });
        resolve(
          JSON.stringify({
            exitCode: typeof error?.code === "number" ? error.code : 0,
            stdout: truncate(stdout),
            stderr: truncate(stderr || error?.message || ""),
          }),
        );
      },
    );
  });
}

function mergeToolDelta(calls, deltaCalls = []) {
  for (const delta of deltaCalls || []) {
    const index = Number.isInteger(delta.index) ? delta.index : calls.length;
    if (!calls[index]) {
      calls[index] = {
        id: delta.id || "",
        type: delta.type || "function",
        function: { name: "", arguments: "" },
      };
    }
    const current = calls[index];
    if (delta.id) current.id = delta.id;
    if (delta.type) current.type = delta.type;
    if (delta.function?.name) current.function.name += delta.function.name;
    if (delta.function?.arguments) current.function.arguments += delta.function.arguments;
  }
}

class Sub2ApiAcpClient extends EventEmitter {
  constructor({ cwd, config, log = () => {} }) {
    super();
    this.cwd = cwd;
    this.config = {
      enabled: true,
      baseUrl: normalizeBaseUrl(config?.baseUrl || process.env.SUB2API_BASE_URL),
      apiKey: config?.apiKey || process.env.SUB2API_API_KEY || "",
      model: config?.model || process.env.SUB2API_MODEL || DEFAULT_MODEL,
    };
    this.log = log;
    this.sessionId = null;
    this.started = false;
    this.currentModelId = this.config.model;
    this.lastModels = this.modelsPayload();
    this.history = [];
    this.tools = this.toolDefinitions();
  }

  get proc() {
    return this.started ? { pid: process.pid } : null;
  }

  setAutoApprove() {}

  async start() {
    if (!this.config.apiKey) throw new Error("sub2api backend missing apiKey");
    this.started = true;
    this.emit("initialized");
  }

  modelsPayload() {
    return {
      currentModelId: this.currentModelId || this.config.model,
      availableModels: [
        {
          modelId: DEFAULT_MODEL,
          name: DEFAULT_MODEL,
          description: "Grok 4.5 via sub2api",
        },
      ],
    };
  }

  async newSession() {
    const id = `sub2api-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.sessionId = id;
    this.history = [];
    this.writeSummary("New chat");
    const res = { sessionId: id, models: this.modelsPayload() };
    this.emit("session", res);
    return res;
  }

  async loadSession(sessionId) {
    this.sessionId = sessionId;
    this.history = this.loadHistory(sessionId);
    const res = { sessionId, models: this.modelsPayload() };
    this.emit("session", res);
    return res;
  }

  async setModel(modelId) {
    this.currentModelId = modelId || DEFAULT_MODEL;
    this.emit("model", this.currentModelId);
    return { sessionId: this.sessionId, models: this.modelsPayload() };
  }

  cancel() {}

  dispose() {
    this.started = false;
    this.emit("exit", 0);
  }

  async prompt(blocks) {
    if (!this.sessionId) throw new Error("no session");
    const text = textFromBlocks(blocks).trim();
    if (!text) throw new Error("empty prompt");

    this.history.push({ role: "user", content: text });
    this.appendHistory("user", text);

    const answer = await this.runChatLoop();
    if (answer) {
      this.history.push({ role: "assistant", content: answer });
      this.appendHistory("assistant", answer);
      this.writeSummary(text.slice(0, 60) || "sub2api chat");
    }
    return { ok: true };
  }

  async runChatLoop() {
    for (let i = 0; i < MAX_TOOL_ROUNDS; i += 1) {
      const message = await this.streamChatOnce();
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.filter(Boolean) : [];
      if (toolCalls.length) {
        this.history.push({
          role: "assistant",
          content: message.content || "",
          tool_calls: toolCalls,
        });
        for (const call of toolCalls) {
          const result = await this.runToolCall(call);
          this.history.push({
            role: "tool",
            tool_call_id: call.id,
            content: truncate(result, MAX_HISTORY_TOOL_CONTENT),
          });
          this.emit("toolCall", {
            toolCallId: call.id,
            title: call.function?.name || "tool",
            status: "completed",
            rawInput: safeToolInput(call.function?.arguments || "{}"),
            content: result,
          });
        }
        continue;
      }

      return message.content || "";
    }
    const message = await this.streamChatOnce({
      toolsEnabled: false,
      messages: this.finalMessagesAfterToolLimit(),
    });
    return message.content || "";
  }

  chatMessages() {
    return [
      { role: "system", content: SYSTEM_PROMPT },
      ...this.history.map((m) => ({
        role: m.role,
        content: m.content,
        tool_call_id: m.tool_call_id,
        tool_calls: m.tool_calls,
      })),
    ];
  }

  finalMessagesAfterToolLimit() {
    const messages = [
      {
        role: "system",
        content:
          `${SYSTEM_PROMPT}\n\n你已经连续调用了较多本地工具。现在不要再调用工具，必须基于已有工具结果直接给出最终结论、已完成事项和下一步。`,
      },
    ];
    let toolContext = "";
    for (const m of this.history) {
      if (m.role === "user") {
        messages.push({ role: "user", content: m.content || "" });
      } else if (m.role === "assistant" && !m.tool_calls) {
        messages.push({ role: "assistant", content: m.content || "" });
      } else if (m.role === "tool" && m.content) {
        const next = `\n\n[本地工具结果]\n${m.content}`;
        if (toolContext.length + next.length <= MAX_FINAL_TOOL_CONTEXT) {
          toolContext += next;
        }
      }
    }
    if (toolContext) {
      messages.push({ role: "assistant", content: toolContext });
    }
    messages.push({
      role: "user",
      content: "不要继续调用工具。请直接根据上面的本地工具结果给出最终回复。",
    });
    return messages;
  }

  async streamChatOnce(options = {}) {
    const toolsEnabled = options.toolsEnabled !== false;
    const url = `${this.config.baseUrl}/chat/completions`;
    const body = {
      model: this.currentModelId || this.config.model || DEFAULT_MODEL,
      messages: options.messages || this.chatMessages(),
      stream: true,
    };
    if (toolsEnabled) {
      body.tools = this.tools;
      body.tool_choice = "auto";
    }
    const request = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Connection: "close",
      },
      body: JSON.stringify(body),
    };
    let response = null;
    let lastFetchError = null;
    for (let attempt = 0; attempt <= SUB2API_FETCH_RETRIES; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SUB2API_FETCH_TIMEOUT_MS);
      try {
        response = await fetch(url, { ...request, signal: controller.signal });
        clearTimeout(timer);
        break;
      } catch (error) {
        clearTimeout(timer);
        lastFetchError = error;
        if (attempt >= SUB2API_FETCH_RETRIES || !isRetryableFetchError(error)) {
          throw new Error(formatFetchError(error, this.config.baseUrl));
        }
        this.emit("messageChunk", `\n[连接 sub2api 失败，正在第 ${attempt + 1} 次重试]\n`);
        await sleep(SUB2API_FETCH_RETRY_BASE_MS * (attempt + 1));
      }
    }
    if (!response) {
      throw new Error(formatFetchError(lastFetchError, this.config.baseUrl));
    }

    if (!response.ok) {
      const raw = await response.text();
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        data = null;
      }
      const message = data?.error?.message || data?.detail || raw || `HTTP ${response.status}`;
      throw new Error(`sub2api request failed: ${message}`);
    }

    if (!response.body) throw new Error("sub2api stream response has no body");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    const toolCalls = [];

    const handleEvent = (payload) => {
      const line = String(payload || "").trim();
      if (!line || line === "[DONE]") return;
      let data = null;
      try {
        data = JSON.parse(line);
      } catch {
        return;
      }
      const delta = data?.choices?.[0]?.delta || data?.delta || {};
      const text =
        delta.content ||
        delta.text ||
        data?.choices?.[0]?.message?.content ||
        "";
      if (text) {
        content += text;
        this.emit("messageChunk", text);
      }
      mergeToolDelta(toolCalls, delta.tool_calls || data?.choices?.[0]?.message?.tool_calls || []);
    };

    const flushBuffer = () => {
      if (!buffer.trim()) return;
      for (const row of buffer.split(/\r?\n/)) {
        if (row.startsWith("data:")) handleEvent(row.slice(5));
      }
      buffer = "";
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (value) {
          buffer += decoder.decode(value, { stream: !done });
          let sep;
          while ((sep = buffer.indexOf("\n\n")) >= 0) {
            const rawEvent = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            for (const row of rawEvent.split(/\r?\n/)) {
              if (row.startsWith("data:")) handleEvent(row.slice(5));
            }
          }
        }
        if (done) break;
      }
    } catch (error) {
      flushBuffer();
      if (isRetryableFetchError(error) && content) {
        const notice = "\n\n[连接中断，已保留已收到内容，可继续发送“继续”]";
        content += notice;
        this.emit("messageChunk", notice);
        return { content, tool_calls: toolCalls.length ? toolCalls : undefined };
      }
      throw new Error(`sub2api 流式连接中断：${error?.message || String(error)}`);
    }
    flushBuffer();

    return { content, tool_calls: toolCalls.length ? toolCalls : undefined };
  }

  toolDefinitions() {
    return [
      {
        type: "function",
        function: {
          name: "get_system_info",
          description: "Get local OS, user, current directory, and Node runtime information.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      },
      {
        type: "function",
        function: {
          name: "list_directory",
          description: "List files in a directory under the current workspace.",
          parameters: {
            type: "object",
            properties: { path: { type: "string", description: "Relative path, defaults to ." } },
            additionalProperties: false,
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a text file under the current workspace.",
          parameters: {
            type: "object",
            properties: { path: { type: "string", description: "Relative path to a text file" } },
            required: ["path"],
            additionalProperties: false,
          },
        },
      },
      {
        type: "function",
        function: {
          name: "write_file",
          description: "Write a UTF-8 text file under the current workspace.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "Relative path to write" },
              content: { type: "string", description: "Full file content" },
            },
            required: ["path", "content"],
            additionalProperties: false,
          },
        },
      },
      {
        type: "function",
        function: {
          name: "run_powershell",
          description: "Run a PowerShell command in the current workspace.",
          parameters: {
            type: "object",
            properties: { command: { type: "string", description: "PowerShell command" } },
            required: ["command"],
            additionalProperties: false,
          },
        },
      },
    ];
  }

  async runToolCall(call) {
    const name = call?.function?.name;
    let args = {};
    try {
      args = JSON.parse(call?.function?.arguments || "{}");
    } catch {
      args = {};
    }
    try {
      if (name === "get_system_info") {
        return JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          osType: os.type(),
          osRelease: os.release(),
          user: os.userInfo().username,
          cwd: this.cwd,
          node: process.version,
        });
      }
      if (name === "list_directory") {
        const dir = ensureInside(this.cwd, args.path || ".");
        const entries = fs.readdirSync(dir, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
        }));
        return JSON.stringify({ path: dir, entries: entries.slice(0, 300) });
      }
      if (name === "read_file") {
        const file = ensureInside(this.cwd, args.path);
        const stat = fs.statSync(file);
        if (!stat.isFile()) throw new Error("not a file");
        return JSON.stringify({ path: file, content: truncate(fs.readFileSync(file, "utf8")) });
      }
      if (name === "write_file") {
        const file = ensureInside(this.cwd, args.path);
        const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(args.content ?? ""), "utf8");
        const after = fs.readFileSync(file, "utf8");
        this.emit("toolCallUpdate", {
          toolCallId: call.id,
          title: "write_file",
          status: "completed",
          rawInput: safeToolInput(call.function?.arguments || "{}"),
          rawOutput: `wrote ${Buffer.byteLength(after, "utf8")} bytes`,
          content: { path: file, before, after },
        });
        return JSON.stringify({ path: file, bytes: Buffer.byteLength(after, "utf8") });
      }
      if (name === "run_powershell") {
        return runPowerShell(args.command, this.cwd);
      }
      return JSON.stringify({ error: `unknown tool: ${name}` });
    } catch (err) {
      return JSON.stringify({ error: err.message || String(err) });
    }
  }

  loadHistory(sessionId) {
    const file = path.join(sessionDir(this.cwd, sessionId), "chat_history.jsonl");
    if (!fs.existsSync(file)) return [];
    try {
      return fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.role === "user" || row.role === "assistant")
        .map((row) => ({ role: row.role, content: textFromBlocks(row.content) }));
    } catch {
      return [];
    }
  }

  appendHistory(role, text) {
    appendJsonl(path.join(sessionDir(this.cwd, this.sessionId), "chat_history.jsonl"), {
      role,
      type: role,
      content: [{ type: "text", text }],
      created_at: new Date().toISOString(),
    });
  }

  writeSummary(title) {
    const dir = sessionDir(this.cwd, this.sessionId);
    const file = path.join(dir, "summary.json");
    const now = new Date().toISOString();
    const existing = readJson(file) || {};
    const data = {
      ...existing,
      info: { id: this.sessionId, cwd: this.cwd },
      generated_title: existing.generated_title || title || "sub2api chat",
      session_summary: existing.session_summary || title || "sub2api chat",
      created_at: existing.created_at || now,
      updated_at: now,
      last_active_at: now,
      current_model_id: this.currentModelId,
      num_messages: this.history.length,
      num_chat_messages: this.history.length,
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  }
}

function isSub2ApiConfigured(config = {}) {
  return !!(
    config?.enabled &&
    (config?.apiKey || process.env.SUB2API_API_KEY) &&
    (config?.baseUrl || process.env.SUB2API_BASE_URL || DEFAULT_BASE_URL)
  );
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  Sub2ApiAcpClient,
  isSub2ApiConfigured,
};
