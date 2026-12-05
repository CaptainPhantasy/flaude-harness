export type FlaudeWindow = { tokens: number | null; source: string };

export type FlaudeModelRow = {
  id: string;
  providerId: string;
  protocol?: string | null;
  grade?: string | null;
  certifiedAt?: string | null;
  local?: boolean;
  cloud?: boolean;
  active?: boolean;
  window?: FlaudeWindow | null;
  preview?: { reprocessTokens?: number | null; fits?: string | null } | null;
};

export type FlaudeSnapshot = {
  activeModel: string | null;
  lastInputTokens: number | null;
  models: FlaudeModelRow[];
  fetchedAt: number;
};

export type FlaudeStep = { name: string; ok: boolean | null; detail: string };

export type FlaudeImportForm = {
  url: string;
  id: string;
  name: string;
  protocol: string;
  models: string;
  auth: string;
  brokerServer: string;
  consumerId: string;
  context: string;
  numCtx: string;
};

export type FlaudeImportRun = {
  phase: 'idle' | 'running' | 'done' | 'failed';
  title: string;
  steps: FlaudeStep[];
  grade: string | null;
  lines: string[];
  at: number;
};

export type FlaudeLedgerEntry = {
  id?: string;
  date?: string;
  question: string;
  answer: string;
  source?: string;
};

declare module 'claude-code' {
  interface PluginState {
    'flaude-models': {
      snapshot: Shaped<FlaudeSnapshot | null>;
      highlighted: string | null;
      form: Shaped<FlaudeImportForm>;
      run: Shaped<FlaudeImportRun>;
      notice: string | null;
      /** Bumped each time the key field is used, so the pane draws a fresh, empty field. */
      keyEpoch: number;
    }
  }
}
