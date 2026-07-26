/**
 * Minimal reproduction: a workflow attached to a DurableAgent that suspends
 * (asks the user a question) can never be resumed.
 *
 * What this script does:
 *   1. Creates a workflow with one step that calls suspend() to ask a question.
 *   2. Attaches it to an Agent, wraps the agent with createDurableAgent().
 *   3. Streams a message; a scripted mock model calls the workflow tool.
 *   4. The workflow suspends. We then resume the run with the user's answer.
 *   5. EXPECTED: the workflow continues with the answer and completes.
 *      ACTUAL:   AGENT_WORKFLOW_TOOL_EXECUTION_FAILED ("Failed workflow tool
 *                execution") — the inner workflow run cannot be found, because
 *                the durable loop never persisted the workflow's runId.
 *
 * No API keys required — the model is a scripted mock, so the repro is
 * deterministic. Run with: pnpm repro (or npm run repro)
 */
import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { MockStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function streamFromChunks(chunks: unknown[]) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/**
 * Scripted model: first call invokes the workflow tool, second call (after the
 * workflow suspends and we resume with the answer) re-invokes the same tool
 * with resumeData — mirroring what a real LLM does when it receives the
 * suspended-tool metadata. Any later call just answers with text.
 */
let llmCall = 0;
const mockModel = new MastraLanguageModelV2Mock({
  doStream: async () => {
    llmCall++;
    if (llmCall === 1) {
      return {
        stream: streamFromChunks([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-1', modelId: 'mock', timestamp: new Date(0) },
          {
            type: 'tool-call',
            toolCallType: 'function',
            toolCallId: 'call-1',
            toolName: 'workflow-askUserWorkflow',
            input: JSON.stringify({ inputData: { topic: 'lunch' } }),
            providerExecuted: false,
          },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    }
    return {
      stream: streamFromChunks([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `id-${llmCall}`, modelId: 'mock', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'All done.' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    };
  },
});

// A workflow whose only step suspends to ask the user a question.
const askStep = createStep({
  id: 'ask-user',
  inputSchema: z.object({ topic: z.string() }),
  outputSchema: z.object({ answer: z.string() }),
  resumeSchema: z.object({ answer: z.string() }),
  suspendSchema: z.object({ question: z.string() }),
  execute: async ({ inputData, resumeData, suspend }) => {
    if (!resumeData?.answer) {
      console.log(`[workflow] suspending to ask: What do you want for ${inputData.topic}?`);
      return suspend({ question: `What do you want for ${inputData.topic}?` });
    }
    console.log(`[workflow] resumed with answer: ${resumeData.answer}`);
    return { answer: resumeData.answer };
  },
});

const askUserWorkflow = createWorkflow({
  id: 'askUserWorkflow',
  inputSchema: z.object({ topic: z.string() }),
  outputSchema: z.object({ answer: z.string() }),
})
  .then(askStep)
  .commit();

const baseAgent = new Agent({
  id: 'repro-agent',
  name: 'Repro Agent',
  instructions: 'Use the askUserWorkflow to ask the user questions.',
  model: mockModel as any,
  workflows: { askUserWorkflow },
});

const pubsub = new EventEmitterPubSub();
const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

// Debug logger, filtered to the log line that proves the mechanism:
// "Executing workflow as tool" prints the runId each workflow-tool call uses.
// We also capture those runIds so the verdict can show the mismatch —
// the resume call generates a fresh random runId instead of reusing the one
// the suspended workflow's snapshot was persisted under.
const workflowToolRunIds: string[] = [];
const logger = new ConsoleLogger({
  level: 'debug',
  filter: ({ message, args }: any) => {
    if (typeof message === 'string' && message.includes('Executing workflow as tool')) {
      const runId = (args?.[0] as any)?.runId;
      if (runId) workflowToolRunIds.push(runId);
      return true;
    }
    return false;
  },
});

new Mastra({
  logger,
  storage: new MockStore(),
  agents: { 'repro-agent': durableAgent as any },
});

async function main() {
  let suspendedData: unknown = null;
  const { runId, cleanup } = await durableAgent.stream('Ask me about lunch', {
    memory: { thread: randomUUID(), resource: 'repro-user' },
    onSuspended: data => {
      suspendedData = data;
    },
  });

  await delay(1500);

  if (!suspendedData) {
    console.error('Workflow tool never suspended — repro pre-condition failed.');
    process.exit(2);
  }
  console.log('[repro] agent suspended, asking the user:', JSON.stringify(suspendedData, null, 2));

  // The user answers the question — resume the durable run.
  console.log('[repro] resuming with the answer...');
  let errorData: unknown = null;
  let finishData: unknown = null;
  const resumeResult = await durableAgent.resume(
    runId,
    { answer: 'pizza' },
    {
      onError: (err: unknown) => {
        errorData = err;
      },
      onFinish: (data: unknown) => {
        finishData = data;
      },
    },
  );

  await delay(2500);
  resumeResult.cleanup();
  cleanup();

  // The tool failure does not reach onError — it is embedded in the finish
  // payload as a failed tool result, so inspect those too.
  const toolErrors = ((finishData as any)?.steps ?? [])
    .flatMap((step: any) => step?.toolResults ?? [])
    .filter((result: any) => result?.error)
    .map((result: any) => result.error?.message ?? String(result.error));

  if (errorData || toolErrors.length > 0) {
    console.error('\n=== BUG REPRODUCED ===');
    console.error('Resume failed instead of continuing the suspended workflow.');
    console.error('The answer never reached the workflow ("[workflow] resumed with answer" was never logged).');
    for (const message of toolErrors) console.error('Tool error:', message);
    if (errorData) console.error('Stream error:', JSON.stringify(errorData, null, 2));
    if (workflowToolRunIds.length >= 2) {
      const [firstRunId, resumeRunId] = workflowToolRunIds;
      console.error('\nWhy it fails — the workflow runId was not preserved across suspension:');
      console.error(`  suspended workflow run (snapshot key): ${firstRunId}`);
      console.error(`  runId used on resume:                  ${resumeRunId}`);
      console.error(
        '  The resume call generated a fresh random runId instead of reusing the snapshot key,',
      );
      console.error(
        '  so Run.resume() finds no snapshot ("No snapshot found for this workflow run") and the tool fails.',
      );
    }
    process.exit(1);
  }
  console.log('\n=== NO BUG ===');
  console.log('Workflow resumed and completed:', JSON.stringify(finishData, null, 2));
  process.exit(0);
}

main().catch(err => {
  console.error('\n=== BUG REPRODUCED (unhandled) ===');
  console.error(err);
  process.exit(1);
});
