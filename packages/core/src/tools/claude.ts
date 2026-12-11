import Anthropic from '@anthropic-ai/sdk';
import type { Tool, ToolConfig } from '../types';

const DEFAULT_MODEL = 'claude-3-5-sonnet-20241022';
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TEMPERATURE = 1;

export type ClaudeModel =
  | 'claude-3-5-sonnet-20241022'
  | 'claude-3-5-sonnet-20240620'
  | 'claude-3-5-haiku-20241022'
  | 'claude-3-opus-20240229'
  | 'claude-3-sonnet-20240229'
  | 'claude-3-haiku-20240307'
  | (string & {});

export interface ClaudeTool extends Tool {
  name: 'claude';
  config: ClaudeToolConfig;
}

export interface ClaudeToolConfig extends ToolConfig {
  model?: ClaudeModel;
  apiKey?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
}

export interface ClaudeCallInput {
  prompt: string;
  model?: ClaudeModel;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
}

export interface ClaudeCallOutput {
  text: string;
  model: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
}

export const claudeTool = (config: ClaudeToolConfig = {}): ClaudeTool => {
  const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY not set in config or environment');
  }

  const client = new Anthropic({ apiKey });

  return {
    name: 'claude',
    config,
    call: async (input: ClaudeCallInput): Promise<ClaudeCallOutput> => {
      const model = input.model || config.model || DEFAULT_MODEL;
      const maxTokens = input.maxTokens ?? config.maxTokens ?? DEFAULT_MAX_TOKENS;
      const temperature =
        input.temperature ?? config.temperature ?? DEFAULT_TEMPERATURE;
      const systemPrompt = input.systemPrompt || config.systemPrompt;

      const response = await client.messages.create({
        model,
        max_tokens: maxTokens,
        temperature,
        system: systemPrompt,
        messages: [
          {
            role: 'user',
            content: input.prompt,
          },
        ],
      });

      const textContent = response.content.find((c) => c.type === 'text');
      if (!textContent || textContent.type !== 'text') {
        throw new Error('No text content in Claude response');
      }

      return {
        text: textContent.text,
        model: response.model,
        usage: {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        },
      };
    },
  };
};

export default claudeTool;