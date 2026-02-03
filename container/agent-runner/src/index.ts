/**
 * NanoClaw Agent Runner
 * Runs inside a container, receives config via stdin, outputs result to stdout
 */

import fs from 'fs';
import { spawn } from 'child_process';
import { executeToolCall, ToolCall } from './ipc-tools.js';

interface ContainerInput {
  prompt: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
}

interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  error?: string;
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

function writeOutput(output: ContainerOutput): void {
  console.log(OUTPUT_START_MARKER);
  console.log(JSON.stringify(output));
  console.log(OUTPUT_END_MARKER);
}

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

function readMemoryFile(filePath: string): string | null {
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf-8').trim();
    }
  } catch (err) {
    log(`Failed to read memory file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return null;
}

function buildMemoryContext(): string {
  const globalMemoryPath = fs.existsSync('/workspace/global/CLAUDE.md')
    ? '/workspace/global/CLAUDE.md'
    : '/workspace/project/groups/CLAUDE.md';
  const groupMemoryPath = '/workspace/group/CLAUDE.md';

  const globalMemory = readMemoryFile(globalMemoryPath);
  const groupMemory = readMemoryFile(groupMemoryPath);

  const parts: string[] = [];
  if (globalMemory) {
    parts.push(`GLOBAL MEMORY:\n${globalMemory}`);
  }
  if (groupMemory) {
    parts.push(`GROUP MEMORY:\n${groupMemory}`);
  }
  return parts.length > 0 ? parts.join('\n\n') : '';
}


const TOOL_INSTRUCTIONS = `You are NanoClaw running on Codex. You can call tools to interact with the host.
Always respond with a single JSON object, and nothing else.

Tool call format:
{"type":"tool_call","name":"send_message","arguments":{"text":"..."}}

Final response format:
{"type":"final","content":"..."}

Available tools and arguments:
- send_message: { "text": string }
- schedule_task: { "prompt": string, "schedule_type": "cron"|"interval"|"once", "schedule_value": string, "context_mode"?: "group"|"isolated", "target_group"?: string }
- list_tasks: {}
- pause_task: { "task_id": string }
- resume_task: { "task_id": string }
- cancel_task: { "task_id": string }
`;

function parseJsonResponse(output: string): ToolCall | { type: 'final'; content: string } | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const jsonText = trimmed.slice(start, end + 1);
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

function parseArgs(raw: string): string[] {
  if (!raw.trim()) return [];
  const matches = raw.match(/(?:[^\s"]+|"[^"]*")+/g);
  if (!matches) return [];
  return matches.map(arg => arg.replace(/^"|"$/g, ''));
}

async function runCodex(prompt: string): Promise<string> {
  if (process.env.CODEX_OAUTH_TOKEN && !process.env.OPENAI_OAUTH_TOKEN) {
    process.env.OPENAI_OAUTH_TOKEN = process.env.CODEX_OAUTH_TOKEN;
  }

  const cliPath = process.env.CODEX_CLI_PATH || 'codex';
  const rawArgs = process.env.CODEX_CLI_ARGS || '';
  const args = parseArgs(rawArgs);
  const promptIndex = args.indexOf('{prompt}');
  const usesPromptArg = promptIndex !== -1;

  if (usesPromptArg) {
    args[promptIndex] = prompt;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', data => { stdout += data.toString(); });
    child.stderr.on('data', data => { stderr += data.toString(); });

    child.on('error', err => {
      reject(new Error(`Failed to start Codex CLI: ${err.message}`));
    });

    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`Codex CLI exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
      } else {
        resolve(stdout.trim());
      }
    });

    if (!usesPromptArg) {
      child.stdin.write(prompt);
      child.stdin.end();
    }
  });
}

async function main(): Promise<void> {
  let input: ContainerInput;

  try {
    const stdinData = await readStdin();
    input = JSON.parse(stdinData);
    log(`Received input for group: ${input.groupFolder}`);
  } catch (err) {
    writeOutput({
      status: 'error',
      result: null,
      error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`
    });
    process.exit(1);
  }

  let result: string | null = null;

  // Add context for scheduled tasks
  let prompt = input.prompt;
  if (input.isScheduledTask) {
    prompt = `[SCHEDULED TASK - You are running automatically, not in response to a user message. Use send_message if needed to communicate with the user.]\n\n${input.prompt}`;
  }

  try {
    log('Starting Codex agent...');

    const memoryContext = buildMemoryContext();
    let workingPrompt = `${TOOL_INSTRUCTIONS}\n\n${memoryContext ? `${memoryContext}\n\n` : ''}${prompt}`;
    const toolContext = {
      chatJid: input.chatJid,
      groupFolder: input.groupFolder,
      isMain: input.isMain
    };

    const maxSteps = parseInt(process.env.CODEX_MAX_STEPS || '6', 10);
    for (let step = 0; step < maxSteps; step++) {
      const output = await runCodex(workingPrompt);
      const parsed = parseJsonResponse(output);

      if (parsed && parsed.type === 'tool_call') {
        const toolResult = await executeToolCall(parsed, toolContext);
        workingPrompt = `${TOOL_INSTRUCTIONS}\n\n${prompt}\n\nTool result:\n${toolResult}\n\nRespond with another tool call or final response.`;
        continue;
      }

      if (parsed && parsed.type === 'final') {
        result = parsed.content;
      } else {
        result = output;
      }
      break;
    }

    log('Codex agent completed successfully');
    writeOutput({
      status: 'success',
      result
    });

  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log(`Agent error: ${errorMessage}`);
    writeOutput({
      status: 'error',
      result: null,
      error: errorMessage
    });
    process.exit(1);
  }
}

main();
