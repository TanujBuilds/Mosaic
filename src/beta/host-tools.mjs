// The coding app receives this tool list in every Mosaic chat, so its size is
// paid on each turn. The coordinator keeps every tool for its own clients (the
// observer, dashboard and terminal call it directly, not through this list).

// Features coding apps do not drive: service control, learning and memory
// maintenance, workflow recipes, task-group backlogs, routing previews and
// local notification/priority bookkeeping. None appeared in saved host chats,
// and no host-facing instruction or recovery hint names them.
export const hostHiddenTools = new Set([
  'service_stop',
  'learning_get',
  'learning_propose',
  'learning_correct',
  'learning_archive',
  'learning_quarantine',
  'learning_evaluate',
  'learning_promote',
  'learning_rollback',
  'memory_retrieve',
  'workflow_recipe_list',
  'workflow_recipe_inspect',
  'workflow_recipe_preview',
  'workflow_recipe_submit',
  'workflow_submit',
  'backlog_preview',
  'backlog_submit',
  'backlog_inspect',
  'routing_preview',
  'notification_ack',
  'task_priority',
]);

// The full goal manifest schema is about 9 KiB per tool. Hosts normally use
// assignment_prepare; these remain available for recovery and revisions. The
// coordinator still validates every field against the complete schema.
const compactManifest = {
  type: 'object',
  description:
    'Complete goal manifest. Use the same fields as the assignment_prepare manifest ' +
    '(submissionId, objective, acceptance, mode, environment, limits, project) plus any saved ' +
    'executionPolicy, providerPolicy, reviewPolicy, routingPolicy or overnightPolicy. For a revision, ' +
    'start from the manifest returned by goal_get and change only what the owner approved. The ' +
    'coordinator validates every field and names the first invalid one.',
};
const compactSchemas = new Set(['goal_prepare', 'goal_revision_prepare']);

function compact(tool) {
  if (!compactSchemas.has(tool.name) || !tool.inputSchema?.properties?.manifest) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {...tool.inputSchema.properties, manifest: compactManifest},
    },
  };
}

export function hostTools(all) {
  return all.filter(tool => !hostHiddenTools.has(tool.name)).map(compact);
}
