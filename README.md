# Reproduction: DurableAgent + suspending workflow tool can never be resumed

A workflow attached to a `DurableAgent` that suspends (asks the user a question)
can never be resumed. The user's answer arrives, but the workflow tool fails with
`[Agent:...] - Failed workflow tool execution` and the answer never reaches the
suspended workflow step.

## Expected behavior

After `durableAgent.resume(runId, { answer: 'pizza' })`, the suspended workflow
step should receive `resumeData.answer === 'pizza'` and complete — the same way
the regular (non-durable) `Agent` resumes workflow tools.

## Actual behavior

The resumed tool call fails with `AGENT_WORKFLOW_TOOL_EXECUTION_FAILED`
("Failed workflow tool execution"). The inner cause is
`No snapshot found for this workflow run: askUserWorkflow <random-uuid>` —
the workflow tool generates a fresh runId on resume because the durable loop
never persisted the suspended workflow's runId. An LLM that then retries the
tool restarts the workflow from the beginning and re-asks the same question,
looping forever.

## Steps to reproduce

```bash
pnpm install   # or npm install
pnpm repro     # or npm run repro
```

No API keys needed — the model is a scripted mock (exercising the exact same
durable tool-call path a real LLM does), so the repro is deterministic.

The script:

1. creates a workflow whose only step calls `suspend({ question })`,
2. attaches it to an `Agent`, wraps it with `createDurableAgent()`,
3. streams a message; the model calls the `workflow-askUserWorkflow` tool,
4. the workflow suspends with the question (works correctly),
5. resumes the run with the user's answer,
6. prints `=== BUG REPRODUCED ===` with the tool error, and shows that
   `[workflow] resumed with answer: ...` was never logged.

### Sample output

```text
Executing workflow as tool { workflow: 'askUserWorkflow', runId: '773f836e-0230-4244-801b-d0a274f24cda', ... }
[workflow] suspending to ask: What do you want for lunch?
[repro] agent suspended, asking the user: { "suspendPayload": { "question": "What do you want for lunch?" }, ... }
[repro] resuming with the answer...
Executing workflow as tool { workflow: 'askUserWorkflow', runId: '54c06b2a-063a-4cdd-a192-ae97899c006e', ... }

=== BUG REPRODUCED ===
Resume failed instead of continuing the suspended workflow.
The answer never reached the workflow ("[workflow] resumed with answer" was never logged).
Tool error: [Agent:Repro Agent] - Failed workflow tool execution

Why it fails — the workflow runId was not preserved across suspension:
  suspended workflow run (snapshot key): 773f836e-0230-4244-801b-d0a274f24cda
  runId used on resume:                  54c06b2a-063a-4cdd-a192-ae97899c006e
  The resume call generated a fresh random runId instead of reusing the snapshot key,
  so Run.resume() finds no snapshot ("No snapshot found for this workflow run") and the tool fails.
```

Note the two `Executing workflow as tool` debug lines (from `@mastra/core`'s own
logger): the resume call runs the workflow tool under a **different, freshly
generated runId** — the snapshot saved under the first runId is never found.

## Root cause (traced in @mastra/core source)

To resume, the workflow tool wrapper needs the suspended run's id back:
`runIdToUse = suspendedToolRunId || randomUUID()` (`agent/agent.ts`, workflow
tool `execute`). When the inner workflow suspends, the wrapper hands that id up
via `suspend(payload, { ..., runId: runIdToUse })`.

- The **regular loop** preserves it: `loop/workflows/agentic-execution/tool-call-step.ts`
  stores `suspendedToolRunId: options.runId` in the suspend payload and message
  metadata, and re-injects `args.suspendedToolRunId` on resume. (A comment there
  documents this exact failure mode being fixed before: "…omitted
  suspendedToolRunId — without it, workflow tools start a fresh run and re-suspend.")
- The **durable loop's copy** drops it: in
  `agent/durable/workflows/steps/tool-call.ts`, the in-execution suspend callback
  reads only `suspendOptions.resumeSchema` / `resumeLabel` and discards
  `suspendOptions.runId`; the metadata it writes stores the *agent run's* id
  instead. `grep -r suspendedToolRunId src/agent/durable/` → zero matches.

On resume the wrapper therefore gets no `suspendedToolRunId`, mints a fresh
`randomUUID()`, and `Run.resume()` throws at the snapshot lookup
(`workflows/workflow.ts`: "No snapshot found for this workflow run"), which the
wrapper converts to `AGENT_WORKFLOW_TOOL_EXECUTION_FAILED`.

Related but distinct:
[mastra-ai/mastra#19699](https://github.com/mastra-ai/mastra/issues/19699) and
[mastra-ai/mastra#19873](https://github.com/mastra-ai/mastra/issues/19873)
(Inngest-engine resume issues). This
bug is in `@mastra/core`'s durable loop itself and reproduces without Inngest,
and specifically affects workflow-as-tool suspension (the answer *is* delivered;
the snapshot key is lost).

## Environment

- @mastra/core 1.52.1
- Node 24.13.0, macOS 15.7 (arm64)
- LLM provider: none (scripted mock model)
