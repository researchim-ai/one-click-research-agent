import type { ToolDefinition } from './tool-registry'
const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]+$', minLength: 1, maxLength: 32 }
const title = { type: 'string', minLength: 1, maxLength: 400 }
export const TASK_TOOLS: ToolDefinition[] = [
 { type: 'function', function: { name: 'update_task',
   description: 'Track a multi-step task: upsert steps and acceptance criteria; record phase or a real blocker/question. Requirements are not deleted by omission. Do not use for simple conversational answers. Done steps are self-reported; verification is separate.',
   parameters: { type: 'object', additionalProperties: false, minProperties: 1, properties: {
     title: { type: 'string', minLength: 1, maxLength: 200, description: 'Short user-facing task title in the configured interface language.' },
     phase: { type: 'string', enum: ['understanding', 'gathering', 'executing', 'verifying'] },
     status: { type: 'string', enum: ['running', 'awaiting_input', 'blocked'] }, reason: { type: 'string', maxLength: 1000 },
     steps: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false,
       required: ['id','title','status'], properties: { id, title, status: { type: 'string', enum: ['pending','doing','done'] } } } },
     criteria: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false,
       required: ['id','title'], properties: { id, title } } },
   } },
 } },
 { type: 'function', function: { name: 'verify_task',
   description: 'Run bounded read-only acceptance checks for declared task criteria. File paths are workspace-relative. tool_succeeded uses target=runtime observation_id and expected=literal output text; no fabricated result is accepted. Checks are mechanical, not proof of factual correctness. Changed files require re-verification.',
   parameters: { type: 'object', additionalProperties: false, required: ['checks'], properties: {
     checks: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false,
       required: ['criterion_id','kind','target','expected'], properties: { criterion_id: id,
         kind: { type: 'string', enum: ['file_exists','text_contains','json_valid','sha256','tool_succeeded','response_contains'] },
         target: { type: 'string', minLength: 1, maxLength: 1000, description: 'Workspace-relative file path; actual observation_id for tool_succeeded; final_response for response_contains.' },
         expected: { type: 'string', maxLength: 2000, description: 'Literal expected text for text_contains/tool_succeeded, SHA256 for sha256. Empty string for file_exists/json_valid. response_contains registers required final-answer text, checked when answering.' },
       } } },
   } },
 } },
]

/** Keep the model-facing schema flat for local backends; verification semantics remain typed. */
export function decodeTaskChecks(checks: Array<{ criterion_id: string; kind: import('./task-state').TaskCheck['kind']; target: string; expected: string }>): import('./task-state').TaskCheck[] {
  return checks.map(c => ({ criterion_id: c.criterion_id, kind: c.kind,
    ...(c.kind === 'response_contains' ? { text: c.expected } : c.kind === 'tool_succeeded' ? { observation_id: c.target, text: c.expected }
      : { path: c.target, ...(c.kind === 'text_contains' ? { text: c.expected } : c.kind === 'sha256' ? { sha256: c.expected } : {}) }),
  }))
}

export function taskToolDefinitions(language: 'ru' | 'en'): ToolDefinition[] {
  return TASK_TOOLS.map(tool => tool.function.name === 'update_task' ? {
    ...tool, function: { ...tool.function, description: (language === 'ru'
      ? 'Ведите план задачи; title, названия steps/criteria и reason пишите по-русски. '
      : 'Track the task plan and acceptance criteria in English. ') + tool.function.description + ' Preserve paths, code, identifiers and exact expected values.' },
  } : tool)
}
