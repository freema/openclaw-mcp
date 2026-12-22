// Instance configuration for multi-instance support

export interface InstanceConfig {
  name: string;
  url: string;
  token?: string;
  agentId?: string;
  timeout?: number;
  default?: boolean;
}

// OpenAI-compatible API types

export interface OpenAIChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: string;
      content: string;
    };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// Streaming chunk shape (`stream: true`), delivered as SSE `data:` lines
export interface OpenAIChatCompletionChunk {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      role?: string;
      content?: string;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  /** Some gateways report a mid-stream failure after a 200 response. */
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

// MCP-facing types (facade over OpenAI response)

export interface OpenClawChatResponse {
  response: string;
  model?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  /** True when the gateway stopped at its output-token limit (finish_reason: length). */
  truncated?: boolean;
}

export interface OpenClawHealthResponse {
  status: 'ok' | 'error';
  message?: string;
}
