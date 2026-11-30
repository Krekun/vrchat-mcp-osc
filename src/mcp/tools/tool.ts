import { type CallToolResult, type McpServer, type ServerContext, type ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ChatboxRateLimitError } from '../../state/chatbox-limiter.js';
import { logger } from '../../utils/logger.js';

export const oscValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null(),
  z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))]);
export const parameterTypeSchema = z.enum(['Bool', 'Int', 'Float', 'String', 'Unknown']);
export const deliveryStatusSchema = z.enum(['sent', 'confirmed', 'unconfirmed']);
export const oscStringSchema = z.string().refine(value => !value.includes('\0'), 'OSC strings cannot contain NUL.');
export const floatSchema = z.number().min(-3.4028234663852886e38).max(3.4028234663852886e38);
export const vectorSchema = z.object({ x: floatSchema, y: floatSchema, z: floatSchema });

export function registerTool<Input extends z.ZodRawShape, Output extends z.ZodRawShape>(
  server: McpServer, name: string, config: {
    title: string;
    description: string;
    inputSchema: z.ZodObject<Input>;
    outputSchema: z.ZodObject<Output>;
    annotations?: ToolAnnotations;
    _meta?: Record<string, unknown>;
  }, handler: (args: z.output<z.ZodObject<Input>>, context: ServerContext) =>
    z.input<z.ZodObject<Output>> | Promise<z.input<z.ZodObject<Output>>>,
  formatText: (output: z.input<z.ZodObject<Output>>) => string = output => JSON.stringify(output),
): void {
  server.registerTool(name, {
    ...config,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...config.annotations },
  }, async (args, context): Promise<CallToolResult> => {
    try {
      context.mcpReq.signal.throwIfAborted();
      const output = await handler(args, context);
      return { content: [{ type: 'text', text: formatText(output) }], structuredContent: output };
    } catch (error) {
      const message = context.mcpReq.signal.aborted ? 'The request was cancelled.' :
        error instanceof Error ? error.message : 'The requested operation failed.';
      const structuredContent = error instanceof ChatboxRateLimitError ?
        { error: message, retryAfterSeconds: error.retryAfterSeconds } : { error: message };
      return { isError: true, content: [{ type: 'text', text: message }], structuredContent };
    }
  });
}

export async function progress(context: ServerContext, completed: number, total: number, message: string): Promise<void> {
  const progressToken = context.mcpReq._meta?.progressToken;
  if (progressToken === undefined || context.mcpReq.signal.aborted) return;
  try {
    await context.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: completed, total, message } });
  } catch {
    logger.debug('Could not deliver an MCP progress notification');
  }
}
