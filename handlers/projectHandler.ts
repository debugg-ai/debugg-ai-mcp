/**
 * project tool dispatcher (epic yg7o6, C3).
 * Routes the `action` discriminator to the existing per-verb handler bodies.
 * update sets browserSize only; rename and delete are in the web app (D8).
 */
import { ProjectInput, ToolContext, ToolResponse } from '../types/index.js';
import { searchProjectsHandler } from './searchProjectsHandler.js';
import { createProjectHandler } from './createProjectHandler.js';
import { updateProjectHandler } from './updateProjectHandler.js';

export async function projectHandler(input: ProjectInput, ctx: ToolContext): Promise<ToolResponse> {
  switch (input.action) {
    case 'get':
      return searchProjectsHandler({ uuid: input.uuid }, ctx);
    case 'list':
      return searchProjectsHandler({ q: input.q, page: input.page, pageSize: input.pageSize }, ctx);
    case 'create': {
      const { action, ...rest } = input;
      return createProjectHandler(rest, ctx);
    }
    case 'update':
      return updateProjectHandler({ uuid: input.uuid, browserSize: input.browserSize }, ctx);
  }
}
