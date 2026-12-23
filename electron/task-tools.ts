import type { ToolDefinition } from './tool-registry'
const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]+$', minLength: 1, maxLength: 32 }
const title = { type: 'string', minLength: 1, maxLength: 400 }
export const TASK_TOOLS: ToolDefinition[] = [
 { type: 'function', function: { name: 'update_task',
   description: 'Track a multi-step task: upsert steps and acceptance criteria; record phase or a real blocker/question. Criteria should test requested deliverable behavior, not administrative task-tool calls; runtime already tracks pending steps and experiments. Requirements are not deleted by omission. Do not use for simple conversational answers. Done steps are self-reported; verification is separate.',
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
   description: 'Run bounded read-only acceptance checks for declared task criteria. File paths are workspace-relative. For unchanged files use sha256 with original read_file SHA256; existence is not preservation. For a recorded experiment use experiment_concluded, target=experiment id, expected=supported/refuted/inconclusive or empty for any concluded outcome. tool_succeeded uses actual observation_id and stable literal output such as OK, not elapsed times. All checks for a criterion are required; adding a new expected literal does not remove an old assertion. If a verification method was wrong, replace_existing=true with reason explicitly replaces checks ONLY for criteria in this call and preserves their history; retain independent requirements and mandatory project gates. Do not weaken requested behavior. Mechanical checks do not prove semantic truth.',
   parameters: { type: 'object', additionalProperties: false, required: ['checks'], properties: {
     replace_existing: {type:'boolean'}, reason: {type:'string',minLength:1,maxLength:1000},
     checks: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false,
       required: ['criterion_id','kind','target','expected'], properties: { criterion_id: id,
         kind: { type: 'string', enum: ['file_exists','text_contains','json_valid','sha256','tool_succeeded','response_contains','experiment_concluded'] },
         target: { type: 'string', minLength: 1, maxLength: 1000, description: 'Workspace-relative file path; actual observation_id for tool_succeeded; final_response for response_contains.' },
         expected: { type: 'string', maxLength: 2000, description: 'Literal expected text for text_contains/tool_succeeded, SHA256 for sha256. Empty string for file_exists/json_valid. response_contains registers required final-answer text, checked when answering.' },
       } } },
   } },
 } },
 { type: 'function', function: { name: 'record_experiment',
   description: 'Track an optional hypothesis → experiment → observed result → decision inside the current task. Does not execute commands or grant permissions. plan: id, criterion_id, hypothesis, method, success_criterion, optional parent_id of a finished attempt. In a budgeted report trial use a stable target without output filenames, omit success_criterion on retry. For simple numeric comparisons quote one full JSON result line. A single planned experiment starts automatically before the next authorized execute_command; start with id only is optional or selects one of several plans. One running attempt at a time. conclude: id, outcome, decision, conclusion, evidence with actual post-start observation IDs and literal output quotes. Interpretations are model judgments, not verified task completion. abandon: id and conclusion explaining why it stopped without an outcome. Finished attempts cannot be rewritten. Use normal tools for implementation, then verify_task for end-to-end acceptance.',
   parameters: { type: 'object', additionalProperties: false, required: ['action','id'], properties: {
     action: { type: 'string', enum: ['plan','start','conclude','abandon'] }, id, criterion_id: id, parent_id: id,
     hypothesis: title, method: { type: 'string', minLength: 1, maxLength: 1000 }, success_criterion: title,
     outcome: { type: 'string', enum: ['supported','refuted','inconclusive'] },
     decision: { type: 'string', enum: ['implement','revise','discard','investigate'] },
     conclusion: { type: 'string', minLength: 1, maxLength: 1500 },
     evidence: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false, required: ['observation_id','quote'],
       properties: { observation_id: { type: 'string', minLength: 1, maxLength: 100 }, quote: { type: 'string', minLength: 1, maxLength: 2000 } } } },
   } },
 } },
]

/** Keep the model-facing schema flat for local backends; verification semantics remain typed. */
export function decodeTaskChecks(checks: Array<{ criterion_id: string; kind: import('./task-state').TaskCheck['kind']; target: string; expected: string }>): import('./task-state').TaskCheck[] {
  for (const check of checks) {
    if (check.target === 'final_response' && check.kind !== 'response_contains') throw new Error('final_response is a reserved answer target, not a file or observation. Use kind response_contains for answer text, or tool_succeeded with an actual observation_id for executed checks. No checks were stored.')
    if (check.kind === 'response_contains' && check.target !== 'final_response') throw new Error('response_contains requires target final_response. No checks were stored.')
  }
  return checks.map(c => ({ criterion_id: c.criterion_id, kind: c.kind,
    ...(c.kind === 'experiment_concluded' ? {experiment_id:c.target,text:c.expected} : c.kind === 'response_contains' ? { text: c.expected } : c.kind === 'tool_succeeded' ? { observation_id: c.target, text: c.expected }
      : { path: c.target, ...(c.kind === 'text_contains' ? { text: c.expected } : c.kind === 'sha256' ? { sha256: c.expected } : {}) }),
  }))
}

export function taskToolDefinitions(language: 'ru' | 'en', managedReport = false): ToolDefinition[] {
  if (managedReport) {
    // The managed planner and gates own the checklist. Keep pause / steering
    // available without asking the model to invent a parallel acceptance plan.
    return TASK_TOOLS.map(tool => {
      if (tool.function.name !== 'update_task') return tool
      const { status, reason } = tool.function.parameters.properties
      return { ...tool, function: { ...tool.function,
        description: 'Report a real blocker or question in ' + (language === 'ru' ? 'Russian' : 'English') +
          '. The saved research plan and quality gates already track all research progress. Do not duplicate them.',
        parameters: { ...tool.function.parameters, required: ['status','reason'],
          properties: { status: { ...status, enum:['blocked','awaiting_input'] }, reason: { ...reason, minLength: 1 } } },
      } }
    })
  }
  return TASK_TOOLS.map(tool => ['update_task','record_experiment'].includes(tool.function.name) ? {
    ...tool, function: { ...tool.function, description: (language === 'ru'
      ? 'Пользовательские описания, гипотезы, методы, выводы, title, названия steps/criteria и reason пишите по-русски. '
      : 'Track the task plan and acceptance criteria in English. ') + tool.function.description + ' Preserve paths, code, identifiers and exact expected values.' },
  } : tool)
}
