import fs from 'fs';
import path from 'path';
import { CronExpressionParser } from 'cron-parser';

const IPC_DIR = '/workspace/ipc';
const MESSAGES_DIR = path.join(IPC_DIR, 'messages');
const TASKS_DIR = path.join(IPC_DIR, 'tasks');

export interface ToolContext {
  chatJid: string;
  groupFolder: string;
  isMain: boolean;
}

export type ToolCall =
  | { type: 'tool_call'; name: 'send_message'; arguments: { text: string } }
  | { type: 'tool_call'; name: 'schedule_task'; arguments: { prompt: string; schedule_type: 'cron' | 'interval' | 'once'; schedule_value: string; context_mode?: 'group' | 'isolated'; target_group?: string } }
  | { type: 'tool_call'; name: 'list_tasks'; arguments: Record<string, never> }
  | { type: 'tool_call'; name: 'pause_task'; arguments: { task_id: string } }
  | { type: 'tool_call'; name: 'resume_task'; arguments: { task_id: string } }
  | { type: 'tool_call'; name: 'cancel_task'; arguments: { task_id: string } };

function writeIpcFile(dir: string, data: object): string {
  fs.mkdirSync(dir, { recursive: true });

  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const filepath = path.join(dir, filename);

  const tempPath = `${filepath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
  fs.renameSync(tempPath, filepath);

  return filename;
}

function summarizeTasks(tasks: { id: string; prompt: string; schedule_type: string; schedule_value: string; status: string; next_run: string }[]): string {
  if (tasks.length === 0) {
    return 'No scheduled tasks found.';
  }

  return tasks.map(t =>
    `- [${t.id}] ${t.prompt.slice(0, 50)}... (${t.schedule_type}: ${t.schedule_value}) - ${t.status}, next: ${t.next_run || 'N/A'}`
  ).join('\n');
}

function listTasks(ctx: ToolContext): string {
  const tasksFile = path.join(IPC_DIR, 'current_tasks.json');
  if (!fs.existsSync(tasksFile)) {
    return 'No scheduled tasks found.';
  }

  try {
    const allTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf-8'));
    const tasks = ctx.isMain
      ? allTasks
      : allTasks.filter((t: { groupFolder: string }) => t.groupFolder === ctx.groupFolder);
    return summarizeTasks(tasks);
  } catch (err) {
    return `Error reading tasks: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function scheduleTask(ctx: ToolContext, args: { prompt: string; schedule_type: 'cron' | 'interval' | 'once'; schedule_value: string; context_mode?: 'group' | 'isolated'; target_group?: string }): string {
  if (args.schedule_type === 'cron') {
    try {
      CronExpressionParser.parse(args.schedule_value);
    } catch (err) {
      return `Invalid cron: "${args.schedule_value}". Use format like "0 9 * * *" (daily 9am) or "*/5 * * * *" (every 5 min).`;
    }
  } else if (args.schedule_type === 'interval') {
    const ms = parseInt(args.schedule_value, 10);
    if (isNaN(ms) || ms <= 0) {
      return `Invalid interval: "${args.schedule_value}". Must be positive milliseconds (e.g., "300000" for 5 min).`;
    }
  } else if (args.schedule_type === 'once') {
    const date = new Date(args.schedule_value);
    if (isNaN(date.getTime())) {
      return `Invalid timestamp: "${args.schedule_value}". Use ISO 8601 format like "2026-02-01T15:30:00".`;
    }
  }

  const targetGroup = ctx.isMain && args.target_group ? args.target_group : ctx.groupFolder;

  const data = {
    type: 'schedule_task',
    prompt: args.prompt,
    schedule_type: args.schedule_type,
    schedule_value: args.schedule_value,
    context_mode: args.context_mode || 'group',
    groupFolder: targetGroup,
    chatJid: ctx.chatJid,
    createdBy: ctx.groupFolder,
    timestamp: new Date().toISOString()
  };

  const filename = writeIpcFile(TASKS_DIR, data);

  return `Task scheduled (${filename}): ${args.schedule_type} - ${args.schedule_value}`;
}

function sendMessage(ctx: ToolContext, args: { text: string }): string {
  const data = {
    type: 'message',
    chatJid: ctx.chatJid,
    text: args.text,
    groupFolder: ctx.groupFolder,
    timestamp: new Date().toISOString()
  };

  const filename = writeIpcFile(MESSAGES_DIR, data);
  return `Message queued for delivery (${filename})`;
}

function setTaskStatus(ctx: ToolContext, taskId: string, status: 'pause_task' | 'resume_task' | 'cancel_task'): string {
  const data = {
    type: status,
    taskId,
    groupFolder: ctx.groupFolder,
    isMain: ctx.isMain,
    timestamp: new Date().toISOString()
  };

  writeIpcFile(TASKS_DIR, data);
  const action = status === 'pause_task' ? 'pause' : status === 'resume_task' ? 'resume' : 'cancel';
  return `Task ${taskId} ${action} requested.`;
}

export async function executeToolCall(call: ToolCall, ctx: ToolContext): Promise<string> {
  switch (call.name) {
    case 'send_message':
      return sendMessage(ctx, call.arguments);
    case 'schedule_task':
      return scheduleTask(ctx, call.arguments);
    case 'list_tasks':
      return listTasks(ctx);
    case 'pause_task':
      return setTaskStatus(ctx, call.arguments.task_id, 'pause_task');
    case 'resume_task':
      return setTaskStatus(ctx, call.arguments.task_id, 'resume_task');
    case 'cancel_task':
      return setTaskStatus(ctx, call.arguments.task_id, 'cancel_task');
    default:
      return `Unknown tool: ${call.name}`;
  }
}
