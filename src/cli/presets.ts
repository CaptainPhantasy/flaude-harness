/**
 * Known providers, so `flaude-admin add openai` is enough.
 *
 * Each preset is the address and protocol that provider's own documentation gives. A preset never
 * carries a credential: the key is asked for, read from the environment, or piped in.
 */
import { Protocol } from "../core/registry";

export interface Preset {
  /** The id the provider is registered under, and the word typed after `add`. */
  id: string;
  name: string;
  /** Base URL, including the version segment the provider documents. */
  url: string;
  protocol: Protocol;
  /** Environment variable that holds a key for this provider, if one is conventional. */
  keyEnv?: string;
  /** True for a server the user runs themselves; no key is asked for. */
  local?: boolean;
}

export const PRESETS: Preset[] = [
  { id: "openai", name: "OpenAI", url: "https://api.openai.com/v1", protocol: "openai", keyEnv: "OPENAI_API_KEY" },
  { id: "anthropic", name: "Anthropic", url: "https://api.anthropic.com", protocol: "anthropic", keyEnv: "ANTHROPIC_API_KEY" },
  { id: "deepseek", name: "DeepSeek", url: "https://api.deepseek.com/v1", protocol: "openai", keyEnv: "DEEPSEEK_API_KEY" },
  { id: "groq", name: "Groq", url: "https://api.groq.com/openai/v1", protocol: "openai", keyEnv: "GROQ_API_KEY" },
  { id: "mistral", name: "Mistral", url: "https://api.mistral.ai/v1", protocol: "openai", keyEnv: "MISTRAL_API_KEY" },
  { id: "openrouter", name: "OpenRouter", url: "https://openrouter.ai/api/v1", protocol: "openai", keyEnv: "OPENROUTER_API_KEY" },
  { id: "together", name: "Together", url: "https://api.together.xyz/v1", protocol: "openai", keyEnv: "TOGETHER_API_KEY" },
  { id: "xai", name: "xAI", url: "https://api.x.ai/v1", protocol: "openai", keyEnv: "XAI_API_KEY" },
  { id: "gemini", name: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta/openai", protocol: "openai", keyEnv: "GEMINI_API_KEY" },
  { id: "ollama", name: "Ollama", url: "http://127.0.0.1:11434/v1", protocol: "ollama", local: true },
  { id: "lmstudio", name: "LM Studio", url: "http://127.0.0.1:1234/v1", protocol: "openai", local: true },
  { id: "llamacpp", name: "llama.cpp", url: "http://127.0.0.1:8080/v1", protocol: "openai", local: true },
];

export function findPreset(word: string | undefined): Preset | undefined {
  if (!word) return undefined;
  const key = word.trim().toLowerCase();
  return PRESETS.find((p) => p.id === key) || PRESETS.find((p) => p.id.startsWith(key) && key.length >= 3);
}

/** One line per preset, for the picker and for `flaude-admin add --list`. */
export function presetLines(): string[] {
  return PRESETS.map((p) => `  ${p.id.padEnd(12)} ${p.name.padEnd(16)} ${p.url}${p.local ? "   (local, no key)" : ""}`);
}
