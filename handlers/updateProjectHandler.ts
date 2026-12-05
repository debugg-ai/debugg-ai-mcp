import { ToolContext, ToolResponse } from '../types/index.js';
import { Logger } from '../utils/logger.js';
import { handleExternalServiceError } from '../utils/errors.js';
import { DebuggAIServerClient } from '../services/index.js';
import { config } from '../config/index.js';
import type { SavedBrowserSize } from '../utils/browserSize.js';

const logger = new Logger({ module: 'updateProjectHandler' });

export async function updateProjectHandler(
  input: { uuid: string; browserSize: SavedBrowserSize },
  _context: ToolContext,
): Promise<ToolResponse> {
  const start = Date.now();
  logger.toolStart('update_project', input);
  try {
    const client = new DebuggAIServerClient(config.api.key);
    await client.init();

    const project = await client.updateProject(input.uuid, { browserSize: input.browserSize });

    logger.toolComplete('update_project', Date.now() - start);
    return { content: [{ type: 'text', text: JSON.stringify({ updated: true, project }, null, 2) }] };
  } catch (error: any) {
    if (error?.statusCode === 404 || error?.response?.status === 404) {
      const payload = { error: 'NotFound', message: `Project ${input.uuid} not found.`, uuid: input.uuid };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
    }
    logger.toolError('update_project', error as Error, Date.now() - start);
    throw handleExternalServiceError(error, 'DebuggAI', 'update_project');
  }
}
