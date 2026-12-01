/**
 * Deterministic stand-in for a Pi 0.84 AgentSession. It follows the agent
 * loop rules that matter for customer updates: prompt() emits the user
 * message, steering messages are injected (one at a time) only before the next
 * model call — after a tool batch or after a final answer — and every injected
 * message is announced with message_end before the model sees it.
 */
export type FakeTurn =
  | { text: string }
  /** Without `run`, the session executes the registered custom tool of that name (real tool wrappers). */
  | { tool: { name: string; args?: unknown; id?: string; run?: (signal: AbortSignal) => Promise<unknown> } };

export interface FakeModelContext {
  /** Text of the most recent user message (prompt or injected steer). */
  lastUser: string;
  /** Every user message text the model has seen so far, in order. */
  userTexts: string[];
  signal: AbortSignal;
}

export type FakeModel = (context: FakeModelContext) => Promise<FakeTurn>;

const text = (message: any) => typeof message.content === 'string' ? message.content
  : (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

export class FakePiSession {
  messages: any[] = [];
  isStreaming = false;
  aborted = false;
  disposed = false;
  readonly prompts: string[] = [];
  readonly steered: string[] = [];
  private steering: string[] = [];
  private subscribers: Array<(event: any) => void> = [];
  private controller = new AbortController();

  constructor(private readonly model: FakeModel, private readonly tools: Array<{ name: string; execute: (...args: any[]) => Promise<any> }> = []) {}

  subscribe(callback: (event: any) => void) { this.subscribers.push(callback); return () => {}; }
  private emit(event: any) { for (const subscriber of this.subscribers) subscriber(event); }

  async steer(message: string) {
    this.steered.push(message);
    this.steering.push(message);
  }

  /** Steering messages queued but not yet injected into the model context. */
  get queuedSteering(): readonly string[] { return this.steering; }

  clearQueue() { this.steering = []; }

  async abort() {
    this.aborted = true;
    this.controller.abort();
  }

  dispose() { this.disposed = true; }

  private user(content: string) {
    const message = { role: 'user', content: [{ type: 'text', text: content }], timestamp: Date.now() };
    this.emit({ type: 'message_start', message });
    this.messages.push(message);
    this.emit({ type: 'message_end', message });
  }

  private injectOneSteer(): boolean {
    const next = this.steering.shift();
    if (next === undefined) return false;
    this.user(next);
    return true;
  }

  async prompt(content: string) {
    if (this.isStreaming) throw new Error('Agent is already processing a prompt.');
    if (this.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    this.prompts.push(content);
    this.isStreaming = true;
    try {
      this.user(content);
      this.injectOneSteer();
      for (let turn = 0; turn < 50; turn++) {
        this.emit({ type: 'turn_start' });
        const userTexts = this.messages.filter(message => message.role === 'user').map(text);
        let next: FakeTurn;
        try {
          next = await this.model({ lastUser: userTexts.at(-1) ?? '', userTexts, signal: this.controller.signal });
        } catch (error) {
          if (!this.aborted) throw error;
          next = { text: '' };
        }
        if (this.aborted) {
          const message = { role: 'assistant', stopReason: 'aborted', content: [] };
          this.messages.push(message);
          this.emit({ type: 'message_end', message });
          this.emit({ type: 'turn_end', message, toolResults: [] });
          return;
        }
        if ('tool' in next) {
          const id = next.tool.id ?? `call-${this.messages.length}`;
          const assistant = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: next.tool.name, arguments: next.tool.args ?? {} }] };
          this.messages.push(assistant);
          this.emit({ type: 'message_end', message: assistant });
          this.emit({ type: 'tool_execution_start', toolCallId: id, toolName: next.tool.name, args: next.tool.args ?? {} });
          let result: unknown;
          let isError = false;
          try {
            const registered = this.tools.find(tool => tool.name === next.tool.name);
            if (!next.tool.run && !registered) throw new Error(`Tool ${next.tool.name} is not registered`);
            result = next.tool.run ? await next.tool.run(this.controller.signal)
              : await registered!.execute(id, next.tool.args ?? {}, this.controller.signal);
            isError = Boolean((result as any)?.isError);
          } catch (error) { result = String(error); isError = true; }
          this.emit({ type: 'tool_execution_end', toolCallId: id, toolName: next.tool.name, args: next.tool.args ?? {}, result, isError });
          this.messages.push({ role: 'toolResult', toolCallId: id, content: [{ type: 'text', text: JSON.stringify(result ?? null) }], isError });
          this.emit({ type: 'turn_end', message: assistant, toolResults: [] });
          if (this.aborted) {
            const message = { role: 'assistant', stopReason: 'aborted', content: [] };
            this.messages.push(message);
            this.emit({ type: 'message_end', message });
            return;
          }
          this.injectOneSteer();
          continue;
        }
        const assistant = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: next.text }] };
        this.messages.push(assistant);
        this.emit({ type: 'message_end', message: assistant });
        this.emit({ type: 'turn_end', message: assistant, toolResults: [] });
        // A steer queued during the final answer gets another model call in the same run.
        if (!this.injectOneSteer()) return;
      }
      throw new Error('Fake session exceeded its turn budget');
    } finally {
      this.isStreaming = false;
    }
  }
}

/** Build the module mock for '@earendil-works/pi-coding-agent'. */
export function fakePiSdk(state: { model: FakeModel; sessions: FakePiSession[] }) {
  return {
    ModelRuntime: { create: async () => ({ registerProvider() {}, getModel: () => ({}) }) },
    createAgentSession: async (options: any) => {
      const session = new FakePiSession(context => state.model(context), options?.customTools ?? []);
      state.sessions.push(session);
      return { session };
    },
    SessionManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class {
      constructor(options: any) {
        for (const factory of options.extensionFactories ?? []) factory({ on() {} });
      }
      async reload() {}
    },
    getAgentDir: () => '/tmp',
  };
}

export const REVIEW_JSON = JSON.stringify({
  approved: true, claimMode: 'qualified', answersLatestQuestion: true, requestsOnlyMissingDetails: true, usesApplicableEvidence: true,
});

export function finalOutput(reply: string): string {
  return `=== INTERNAL NOTE ===\n${REVIEW_JSON}\nReviewed.\n=== CUSTOMER REPLY ===\n${reply}`;
}
