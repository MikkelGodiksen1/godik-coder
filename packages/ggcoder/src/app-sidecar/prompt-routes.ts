import {
  CHAT_NAME,
  CODER_NAME,
  MENTOR_NAME,
  MOTION_NAME,
} from "@kenkaiiii/gg-engine/internal/core/brand.js";
import type http from "node:http";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isWorkflowCommandText,
  countAssistantMessages,
  shouldStartAutopilotCycle,
  extractTurnToolCalls,
  isMechanicalOnlyTurn,
} from "@kenkaiiii/gg-engine/internal/core/autopilot-gate.js";
import { PROMPT_COMMANDS } from "@kenkaiiii/gg-engine/internal/core/prompt-commands.js";
import { log } from "@kenkaiiii/gg-core";
import { readBody, json } from "./http.js";
import { MAX_PROMPT_BODY_BYTES } from "../utils/http-body.js";
import { type AppAttachment, prepareAttachments } from "./attachments.js";
import { getModel } from "@kenkaiiii/gg-core";
import { saveAutopilot } from "./app-settings.js";
import { MENTOR_ORDER_MAX_CHARS } from "@kenkaiiii/gg-engine/internal/core/mentor-order.js";
import { orderReviewingPlan } from "@kenkaiiii/gg-engine/internal/core/plan-handoff.js";
import {
  appendAutopilotRule,
  normalizeRuleLine,
} from "@kenkaiiii/gg-engine/internal/core/autopilot-rule-suggestions.js";
import { lastAssistantText, buildKenContext } from "./ken-context.js";
import { buildGoalBoard } from "@kenkaiiii/gg-engine/internal/core/goal-board.js";
import { goalsRoot } from "@kenkaiiii/gg-engine/internal/core/goals-store.js";
import { keepAwake } from "./keep-awake.js";
import type { SessionRouteContext } from "./route-context.js";
import { parsePrAnswer } from "./pr-card.js";
import {
  mentionedPaths,
  slashCommandName,
} from "@kenkaiiii/gg-engine/internal/core/trophies/engine.js";
import {
  buildLivePreviewPrompt,
  livePreviewChip,
  parseLivePreviewMeta,
} from "@kenkaiiii/gg-engine/internal/core/live-preview.js";
import type { SlashCommandInfo } from "@kenkaiiii/gg-protocol";

/** Longest client-chosen prompt id the sidecar echoes back; longer ones are replaced. */
const MAX_PROMPT_ID_LENGTH = 128;

/**
 * Payload of `prompt_accepted`: the user prompt POST /prompt just accepted,
 * started or queued. Every window of the session gets it, so a prompt sent by
 * another client (the glasses via gg-bridge, another window) shows up live.
 * `id` is the sender's `meta.promptId` when it gave a usable one, so the
 * window that sent the prompt (and already shows it) can recognise its own;
 * otherwise a fresh id. Injected runs (autopilot, goals, tasks) never send it.
 */
function promptAcceptedPayload(
  text: string,
  meta: { kenSent?: boolean; promptId?: unknown } | undefined,
  attachments: number,
  queued: boolean,
  command: boolean,
): Record<string, unknown> {
  const clientId = meta?.promptId;
  return {
    id:
      typeof clientId === "string" && clientId.length > 0 && clientId.length <= MAX_PROMPT_ID_LENGTH
        ? clientId
        : randomUUID(),
    text,
    ...(meta?.kenSent === true ? { kenSent: true } : {}),
    ...(command ? { command: true } : {}),
    queued,
    attachments,
  };
}

/**
 * Count a sent prompt toward trophies: a slash command (and whether it's the
 * user's own), Enhance, images, `@file` mentions that point at real files,
 * and steering. Best-effort and off the request path.
 */
async function recordPromptTrophies(
  ctx: SessionRouteContext,
  input: { text: string; attachments: number; enhanced: boolean; steer: boolean; expands: boolean },
): Promise<void> {
  try {
    const name = input.attachments === 0 ? slashCommandName(input.text) : null;
    const command = name && (input.expands || name === "add-dir") ? name : null;
    const customCommand =
      command !== null &&
      !PROMPT_COMMANDS.some((c) => c.name === command || c.aliases.includes(command)) &&
      (await ctx.session.loadCustomCommands()).some((c) => c.name.toLowerCase() === command);
    const root = path.resolve(ctx.cwd);
    let fileMentions = 0;
    for (const rel of mentionedPaths(input.text)) {
      const abs = path.resolve(root, rel);
      // Only paths inside the project count; the check is a stat, nothing is read.
      if (abs !== root && !abs.startsWith(root + path.sep)) continue;
      if (
        await fs.stat(abs).then(
          () => true,
          () => false,
        )
      )
        fileMentions++;
    }
    await ctx.trophies.recordPrompt(
      {
        command,
        customCommand,
        enhanced: input.enhanced,
        attachments: input.attachments,
        fileMentions,
        steer: input.steer,
      },
      ctx.sessionId,
    );
  } catch (err) {
    log("DEBUG", "app-sidecar", "prompt trophies failed", {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export function handlePromptRoutes(
  ctx: SessionRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  method: string,
): boolean {
  if (method === "GET" && url === "/commands") {
    if (ctx.mode !== "code") {
      json(res, 200, { commands: [] });
      return true;
    }
    // Workflow commands with agent functionality: built-in prompt templates +
    // the user's own `.gg/commands/*.md`.
    void (async () => {
      const builtins = PROMPT_COMMANDS.map((c): SlashCommandInfo => ({
        name: c.name,
        aliases: c.aliases,
        description: c.description,
        source: "built-in",
      }));
      // Registry commands have dedicated app controls (folders: the More
      // panel's Add folder / Remove folder) or are TUI-only, so none are listed.
      const custom = (await ctx.session.loadCustomCommands())
        // A custom command can't shadow a built-in name.
        .filter((c) => !PROMPT_COMMANDS.some((b) => b.name === c.name))
        .map((c): SlashCommandInfo => ({
          name: c.name,
          aliases: [],
          description: c.description,
          source: "custom",
        }));
      json(res, 200, { commands: [...builtins, ...custom] });
    })();
    return true;
  }

  if (method === "POST" && url === "/prompt") {
    // Per-request: only the prompt that actually claimed the start may release
    // it. A bare release would let an early-returning request (bad JSON, or a
    // prompt that queued) clear a claim another request is still holding.
    let claimedStart = false;
    void readBody(req, res, MAX_PROMPT_BODY_BYTES)
      .then(async (raw) => {
        if (raw === null) return;
        // Not queued as steering: it would land in whatever fix the run is making.
        const held = await ctx.fixAllHolds();
        if (held) {
          json(res, 409, { error: "fix_all_running", message: held });
          return;
        }
        let text: string;
        let attachments: AppAttachment[];
        let meta:
          | {
              kenSent?: boolean;
              enhancements?: unknown[];
              scheduled?: boolean;
              planRevision?: boolean;
              promptId?: unknown;
              livePreview?: unknown;
              prAnswer?: unknown;
            }
          | undefined;
        try {
          const body = JSON.parse(raw) as {
            text?: string;
            attachments?: AppAttachment[];
            meta?: {
              kenSent?: boolean;
              enhancements?: unknown[];
              scheduled?: boolean;
              planRevision?: boolean;
              promptId?: unknown;
              livePreview?: unknown;
              prAnswer?: unknown;
            };
          };
          text = body.text ?? "";
          attachments = Array.isArray(body.attachments) ? body.attachments : [];
          meta = typeof body.meta === "object" && body.meta !== null ? body.meta : undefined;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (!text.trim() && attachments.length === 0) {
          json(res, 400, { error: "empty prompt" });
          return;
        }
        // Live preview: the agent gets the picked element and short-reply rules,
        // while every transcript shows only the typed words (core/live-preview.ts).
        const livePreview = parseLivePreviewMeta(meta?.livePreview);
        const prAnswer = parsePrAnswer(meta?.prAnswer);
        const typed = text;
        if (livePreview) text = buildLivePreviewPrompt(text, livePreview, ctx.cwd);
        const images = attachments.flatMap((a) =>
          a.kind === "image" && typeof a.data === "string"
            ? [
                `data:${/^image\/[\w.+-]+$/.test(a.mediaType) ? a.mediaType : "image/png"};base64,${a.data}`,
              ]
            : [],
        );
        const chips = attachments.flatMap((a) =>
          a.kind === "image"
            ? []
            : [
                {
                  kind: a.kind === "video" ? "video" : "file",
                  name: typeof a.name === "string" ? a.name : "attachment",
                },
              ],
        );
        const announceLivePreview = (queued: boolean): void => {
          // The app's own preview panel shows its message itself; this is for the browser chat.
          if (!livePreview || livePreview.inApp) return;
          ctx.broadcast("live_preview_prompt", {
            text: typed,
            element: livePreview.element ? livePreviewChip(livePreview.element) : null,
            queued,
            // Like the app's own bubble: images as thumbnails, other files as name chips.
            ...(images.length > 0 ? { images } : {}),
            ...(chips.length > 0 ? { attachments: chips } : {}),
          });
        };
        // Before the run checks below, so the run claim stays synchronous with them.
        if (meta?.scheduled !== true) await ctx.startGoalFromMessage(typed);
        // A typed prompt supersedes any question parked on the user: they
        // answered with a message of their own. Release the blocked tool call
        // NOW — otherwise it waits out its ten-minute timeout while this very
        // message sits behind it as steering that only drains once the tool
        // returns, so the turn looks frozen. The webview closes the band on
        // send; a racing /ask POST just 409s.
        // The reply, attachments included, also goes into the question's result,
        // so the model reads it there instead of waiting for it to arrive as
        // steering (on Claude Code that only lands after another turn).
        const answersAsk = ctx.asks.pendingCount > 0;
        const preparedForAsk =
          answersAsk && attachments.length > 0
            ? await prepareAttachments(ctx.cwd, attachments)
            : null;
        ctx.asks.cancelAll({
          action: "cancel",
          superseded: true,
          ...(answersAsk ? { message: text } : {}),
          ...(preparedForAsk?.length
            ? { attachments: ctx.session.askReplyAttachmentParts(preparedForAsk) }
            : {}),
        });
        if (
          ctx.runLifecycle.running &&
          ctx.runLifecycle.isCancellationRequested(ctx.runLifecycle.generation)
        ) {
          const cancelling = ctx.runLifecycle.state === "cancelling";
          json(res, 409, {
            error: cancelling ? "run_cancelling" : "cancel_failed",
            message: cancelling
              ? "The last run is still stopping."
              : "The last run couldn't be stopped. Stop it again first.",
            runState: ctx.runLifecycle.state,
          });
          return;
        }
        // `runClaim` covers the gap before `runAgent` flips `running`: a
        // prompt arriving in that window must queue, not start a second run.
        // Sent from a PR card: that card moves after this run's reply.
        if (prAnswer) ctx.prCards.note(prAnswer.url, prAnswer.answer);
        if (ctx.running || ctx.runClaim.active || ctx.autopilotActive) {
          // Queue prompts as mid-run steering (mirrors the CLI). Also queue while
          // an autopilot cycle is active but between injected runs (build idle,
          // Ken reviewing) so the message never starts a run that collides with
          // an injected one on the same session. Attachments are persisted to
          // .gg/uploads first so the queued media rides the same native-block
          // path as a non-queued attachment prompt when it drains.
          // GODIK CODER: a message (the review box's Reject or Feedback, or
          // anything else) sent while a Mentor-ordre reviews the plan
          // supersedes the plan now, as it would when it drains: the order's
          // review is discarded and the user's message runs next.
          if (
            orderReviewingPlan({
              orderFiring: ctx.mentorOrders.isFiring(),
              reviewing: ctx.autopilotReviewing,
              planPath: ctx.pendingPlanPath,
              running: ctx.running,
            })
          ) {
            ctx.clearPendingPlan();
          }
          const prepared =
            preparedForAsk ??
            (attachments.length > 0 ? await prepareAttachments(ctx.cwd, attachments) : []);
          // kenSent rides the queue entry: the user_hint below is skipped for a
          // queued prompt, so the session records it when the prompt drains.
          const count = ctx.session.queueMessage(text, prepared, {
            answeredAsk: answersAsk,
            kenSent: meta?.kenSent === true,
          });
          announceLivePreview(true);
          // Before the queue snapshot, so the row exists when the snapshot
          // acknowledges it (same order as a local queued send).
          ctx.broadcast(
            "prompt_accepted",
            promptAcceptedPayload(text, meta, attachments.length, true, false),
          );
          ctx.broadcast("queued", { count, messages: ctx.session.listQueuedMessages() });
          json(res, 202, { queued: true, count });
          void recordPromptTrophies(ctx, {
            text: typed,
            attachments: attachments.length,
            enhanced: Array.isArray(meta?.enhancements) && meta.enhancements.length > 0,
            // A scheduled prompt that queued behind a run isn't the user steering.
            steer: meta?.scheduled !== true,
            expands: false,
          });
          return;
        }
        // Claim the run NOW, synchronously. Everything below this line may
        // yield, and `running` does not flip until runAgent begins.
        claimedStart = ctx.runClaim.claim();
        // A scheduled prompt has nobody watching: short ask deadline.
        ctx.scheduledRunActive = meta?.scheduled === true;
        json(res, 202, { accepted: true });
        // Gate inputs captured around the run: whether this turn is a workflow
        // slash command (attachment prompts skip slash expansion entirely), and
        // how many assistant messages the run actually adds. Computed even when
        // autopilot is currently off — the toggle can flip ON mid-run, and the
        // gate reads the post-run value.
        const workflowCommand =
          attachments.length === 0 &&
          isWorkflowCommandText(text, await ctx.loadWorkflowCommandSpecs());
        // Does this input actually expand into a persisted user message? Asked
        // of the session itself, because only it knows whether the command
        // resolves here (name/alias casing, custom `.gg/commands`, non-coder
        // agents that don't expand at all). A looser guess would anchor the
        // hint at +1 with no message to land on — decorating an unrelated
        // later bubble with the wrong `/name`.
        const expandsToTemplate =
          attachments.length === 0 && (await ctx.session.willExpandPromptTemplate(text));
        if (meta?.scheduled === true) {
          void ctx.trophies.count("scheduledRuns", ctx.sessionId);
        } else {
          void recordPromptTrophies(ctx, {
            text: typed,
            attachments: attachments.length,
            enhanced: Array.isArray(meta?.enhancements) && meta.enhancements.length > 0,
            steer: false,
            expands: expandsToTemplate,
          });
        }
        // Webview display hint for this prompt's user bubble (kenSent shimmer
        // label / enhancer highlight segments / the `/name` a command was typed
        // as). Anchored +1 so it attaches to the user message the prompt below
        // is about to push. Queued prompts skip this (their position in the run
        // is unpredictable).
        //
        // Recording the invocation matters because the agent persists the
        // EXPANDED template as the user message. Resume used to recover
        // `/name` by matching that body against the current templates, which
        // silently fails the moment a template is edited or reworded — the
        // reopened session then rendered the raw multi-KB prompt instead of
        // the command chip.
        if (
          expandsToTemplate ||
          prAnswer ||
          (meta && (meta.kenSent === true || Array.isArray(meta.enhancements)))
        ) {
          void ctx.session
            .persistAppMarker(
              "user_hint",
              {
                ...(expandsToTemplate ? { command: text.trim() } : {}),
                ...(meta?.kenSent === true ? { kenSent: true } : {}),
                ...(Array.isArray(meta?.enhancements) ? { enhancements: meta.enhancements } : {}),
                ...(prAnswer ? { prAnswer } : {}),
              },
              1,
            )
            .catch(() => {});
        }
        // Fresh user turn: clear any cancel flag left from a prior cycle so this
        // turn's autopilot review can run.
        ctx.autopilotCancelled = false;
        // GODIK CODER: a new prompt drops any pending rule suggestion; a reply
        // to an Autopilot HUMAN stop may produce a new one (never scheduled runs).
        const humanStop = ctx.ruleSuggestions.takeHumanStop();
        const answersHumanStop = meta?.scheduled === true ? null : humanStop;
        // A typed message while a plan modal/review is pending (reject,
        // feedback, anything) supersedes the pending plan — the bump also
        // invalidates any in-flight Ken plan review.
        ctx.clearPendingPlan();
        const assistantsBefore = countAssistantMessages(ctx.session.getMessages());
        const messagesBefore = ctx.session.getMessages().length;
        // The row goes up before run_start, as it does for a local send.
        ctx.broadcast(
          "prompt_accepted",
          promptAcceptedPayload(
            text,
            meta,
            attachments.length,
            false,
            workflowCommand || expandsToTemplate,
          ),
        );
        announceLivePreview(false);
        await ctx.runAgent(
          text,
          async () => {
            // The review box's Feedback: revise read-only, like Ken's feedback.
            if (meta?.planRevision === true) await ctx.reenterPlanModeForRevision();
            if (attachments.length > 0) {
              // Persist each attachment under .gg/uploads so files are inspectable
              // by the agent's tools, then prompt with the media as native blocks.
              const prepared = await prepareAttachments(ctx.cwd, attachments);
              await ctx.session.promptWithAttachments(text, prepared);
            } else {
              // Pass the raw text straight through. AgentSession.prompt() is the
              // single source of truth for slash-command expansion (built-in +
              // `.gg/commands/*.md` custom), so the agent gets the right body
              // while the webview keeps showing the short `/name`.
              await ctx.session.prompt(text);
            }
          },
          () => ctx.autopilot || ctx.mentorOrders.hasPending(),
        );
        if (answersHumanStop && ctx.autopilot) {
          await ctx.suggestRuleFromReply(answersHumanStop, text);
        }
        // After the user's run settles, kick off Ken's auto-review loop — but
        // only when the turn is actually reviewable (shouldStartAutopilotCycle):
        // workflow commands (/expand, /init, …) end with reports or
        // A/B/C choices reserved for the USER; registry commands (/help) and
        // failed runs add no assistant work to judge; a turn that ended in plan
        // mode has a pending Accept/Reject modal Ken must not preempt. This is
        // the ONLY entry point into the cycle besides the stranded-queue drain —
        // it drives any follow-up GG Coder runs itself, so the shared runAgent
        // finally never recurses.
        // GODIK CODER: a pending Mentor-ordre takes this turn's review instead
        // of Autopilot; it fires once the turn has fully settled (finally below).
        if (!ctx.mentorOrders.hasPending()) {
          const decision = shouldStartAutopilotCycle({
            enabled: ctx.autopilot,
            cancelled: ctx.autopilotCancelled,
            planMode: ctx.session.getPlanMode(),
            // A submitted plan (exit_plan fired) routes into the PLAN review
            // branch — the cycle reviews the plan itself instead of skipping.
            planPending: ctx.pendingPlanPath !== null,
            workflowCommand,
            assistantMessagesAdded:
              countAssistantMessages(ctx.session.getMessages()) - assistantsBefore,
            // Skip the review API call outright for turns that only started a
            // background process (dev server/watcher), ran a read-only lookup, or
            // committed/pushed — Ken's autopilot contract already IGNOREs these,
            // so there's no reason to pay for that verdict.
            mechanicalOnly: isMechanicalOnlyTurn(
              extractTurnToolCalls(ctx.session.getMessages(), messagesBefore),
            ),
          });
          if (decision.start) {
            log("INFO", "app-sidecar", "autopilot cycle starting", { kind: decision.kind });
            await ctx.runAutopilotCycle(text);
            if (!ctx.autopilotCancelled) void ctx.trophies.count("autopilotReviews", ctx.sessionId);
          } else {
            ctx.broadcast("autopilot_ignored", { reason: decision.reason });
            // Autopilot off is the normal case, not an event worth a line per turn.
            if (decision.reason !== "disabled") {
              log("INFO", "app-sidecar", "autopilot skipped", { reason: decision.reason });
            }
          }
        }
        // A prompt sent while Ken was reviewing (build idle) queued but had no
        // run to steer into — run it now as a fresh turn so it never strands.
        await ctx.runStrandedQueue();
      })
      .finally(() => {
        if (claimedStart) {
          ctx.scheduledRunActive = false;
          ctx.runClaim.release();
          // The claim held the plan back until the turn fully settled.
          ctx.offerPendingPlan();
          // GODIK CODER: a Mentor-ordre waiting for this turn fires now.
          queueMicrotask(ctx.fireMentorOrderWhenIdle);
        }
      });
    return true;
  }

  // Ken Kai (mentor): an independent read-only advisory run on the kenSession.
  // Runs concurrently with a build run — its events are ken_-prefixed so the
  // webview keeps the bubbles separate. The context digest is assembled fresh
  // from the BUILD session's transcript each turn (one-way mirror).
  if (method === "POST" && url === "/ken/prompt") {
    if (ctx.mode !== "code") {
      json(res, 404, {
        error: `${MENTOR_NAME} is not available in ${ctx.mode === "chat" ? CHAT_NAME : MOTION_NAME}.`,
      });
      return true;
    }
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let text: string;
      let attachments: AppAttachment[];
      try {
        const body = JSON.parse(raw) as { text?: string; attachments?: AppAttachment[] };
        text = body.text ?? "";
        attachments = Array.isArray(body.attachments) ? body.attachments : [];
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (!text.trim() && attachments.length === 0) {
        json(res, 400, { error: "empty prompt" });
        return;
      }
      if (ctx.kenRunning) {
        json(res, 409, { error: `${MENTOR_NAME} is already thinking — wait for his reply.` });
        return;
      }
      // Images only (screenshots), and only for a model that can see them: Ken
      // has no vision tool to fall back on, so an image must never be dropped.
      if (attachments.length > 0) {
        let refusal: string | null = null;
        if (attachments.some((a) => a.kind !== "image")) {
          refusal = `${MENTOR_NAME} can only take images. Send other files to ${CODER_NAME} instead.`;
        } else {
          try {
            const { model } = (await ctx.ensureKenSession()).getState();
            if (getModel(model)?.supportsImages !== true) {
              refusal = `${MENTOR_NAME}'s model (${model}) can't see images. Pick a model with image input for ${MENTOR_NAME}, or send the image to ${CODER_NAME} instead.`;
            }
          } catch (err) {
            refusal = `${MENTOR_NAME} couldn't start: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        if (refusal) {
          json(res, 400, { error: refusal });
          ctx.broadcastError("ken_error", "ken image refused", new Error(refusal));
          return;
        }
      }
      json(res, 202, { accepted: true });
      ctx.kenRunning = true;
      const releaseKenAwake = keepAwake.acquire("ken");
      ctx.broadcast("ken_run_start", { text });
      try {
        const ken = await ctx.ensureKenSession();
        const otherGoals = await buildGoalBoard(
          goalsRoot(ctx.paths.agentDir),
          ctx.goal?.dir ?? null,
        );
        const digest = await buildKenContext(
          ctx.session,
          ctx.cwd,
          ctx.gitBranch,
          text.trim() || "(No question typed. Look at the attached image and say what matters.)",
          await ctx.loadWorkflowCommandSpecs(),
          ctx.injectedAutopilotPrompts,
          otherGoals,
        );
        log("INFO", "app-sidecar", "ken digest", {
          chars: String(digest.length),
          goalBoardChars: String(otherGoals.length),
          goalBoardGoals: String(otherGoals ? otherGoals.split("\n").length : 0),
        });
        // Same path as GG's own attachments: saved under .gg/uploads, then sent
        // as native image blocks next to the digest.
        const prepared =
          attachments.length > 0 ? await prepareAttachments(ctx.cwd, attachments) : [];
        if (prepared.some((a) => a.kind !== "image")) {
          throw new Error(
            `${MENTOR_NAME} couldn't read the attached image. Try a PNG or JPEG screenshot.`,
          );
        }
        if (prepared.length > 0) await ken.promptWithAttachments(digest, prepared);
        else await ken.prompt(digest);
        // Record the turn against the BUILD session so it persists + survives
        // resume (advisory custom entry, never an LLM message). Reply is Ken's
        // last assistant message; skip persistence if he produced nothing.
        // Images are kept as their saved paths only, never base64.
        const reply = lastAssistantText(ken.getMessages());
        if (reply.trim()) {
          await ctx.session.persistKenTurn(
            text,
            reply,
            prepared.flatMap((a) => (a.path ? [a.path] : [])),
          );
          void ctx.trophies.count("kenQuestions", ctx.sessionId);
        }
      } catch (err) {
        ctx.broadcastError("ken_error", "ken run failed", err);
      } finally {
        releaseKenAwake();
        ctx.kenRunning = false;
        ctx.broadcast("ken_run_end", {});
        const pending = ctx.pendingKenModel;
        ctx.pendingKenModel = null;
        if (pending) await ctx.syncKenModel(pending.provider, pending.model);
      }
    });
    return true;
  }

  if (method === "POST" && url === "/ken/cancel") {
    ctx.kenAbort.abort();
    ctx.kenAbort = new AbortController();
    ctx.kenSession?.setSignal(ctx.kenAbort.signal);
    ctx.kenRunning = false;
    ctx.broadcast("ken_run_end", { cancelled: true });
    json(res, 200, { cancelled: true });
    return true;
  }

  if (method === "POST" && url === "/autopilot") {
    if (ctx.mode !== "code") {
      json(res, 404, {
        error: `Autopilot is not available in ${ctx.mode === "chat" ? CHAT_NAME : MOTION_NAME}.`,
      });
      return true;
    }
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let enabled: boolean;
      try {
        enabled = Boolean((JSON.parse(raw) as { enabled?: boolean }).enabled);
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      ctx.autopilot = enabled;
      await saveAutopilot(ctx.cwd, enabled);
      if (enabled) void ctx.trophies.count("autopilotOn", ctx.sessionId);
      log("INFO", "app-sidecar", "autopilot toggled", { enabled: String(enabled) });
      ctx.broadcast("autopilot", { autopilot: enabled });
      json(res, 200, { autopilot: enabled });
    });
    return true;
  }

  // GODIK CODER: Mentor-ordre. POST stores the one order for GC's current or
  // next finished turn (replacing a pending one); empty text clears it. When GC
  // is idle with a finished turn, the order fires straight away. GET returns
  // the pending/firing order and recent results, so a reconnecting window can
  // tell a finished order from one a restart lost.
  if (url === "/mentor/order" && (method === "POST" || method === "GET")) {
    if (ctx.mode !== "code") {
      json(res, 404, { error: `Mentor orders are only available in ${CODER_NAME}.` });
      return true;
    }
    if (method === "GET") {
      json(res, 200, ctx.mentorOrders.snapshot());
      return true;
    }
    void readBody(req, res).then((raw) => {
      if (raw === null) return;
      let text: string;
      try {
        const body = JSON.parse(raw) as { text?: unknown };
        text = typeof body.text === "string" ? body.text.trim() : "";
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (text.length > MENTOR_ORDER_MAX_CHARS) {
        json(res, 400, {
          error: `An order can be at most ${MENTOR_ORDER_MAX_CHARS} characters.`,
        });
        return;
      }
      if (!text) {
        json(res, 200, { ok: true, cleared: ctx.mentorOrders.clear("cancelled") });
        return;
      }
      const order = ctx.mentorOrders.set(text);
      log("INFO", "app-sidecar", "mentor order stored", { id: order.id });
      json(res, 200, { ok: true, order });
      ctx.fireMentorOrderWhenIdle();
    });
    return true;
  }

  // GODIK CODER (v2): the user clicked Save on a rule suggestion. Appends one
  // line to .gg/autopilot-rules.md under a file lock — only for the suggestion
  // still pending (a cancel or new prompt since then makes it stale).
  if (method === "POST" && url === "/autopilot/rules/append") {
    if (ctx.mode !== "code") {
      json(res, 404, { error: `Autopilot rules are only available in ${CODER_NAME}.` });
      return true;
    }
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let id: string;
      let text: string;
      try {
        const body = JSON.parse(raw) as { id?: unknown; text?: unknown };
        id = typeof body.id === "string" ? body.id : "";
        text = typeof body.text === "string" ? body.text : "";
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (!normalizeRuleLine(text)) {
        json(res, 400, { error: "A rule must be one line of at most 500 characters." });
        return;
      }
      const suggestion = ctx.ruleSuggestions.take(id);
      if (!suggestion) {
        json(res, 409, { error: "This suggestion is no longer pending." });
        return;
      }
      try {
        const line = await appendAutopilotRule(ctx.cwd, text);
        log("INFO", "app-sidecar", "autopilot rule saved", { id });
        json(res, 200, { ok: true, line });
      } catch (err) {
        ctx.ruleSuggestions.restore(suggestion);
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    });
    return true;
  }

  if (method === "POST" && url === "/enhance") {
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let text: string;
      try {
        text = (JSON.parse(raw) as { text?: string }).text ?? "";
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (!text.trim()) {
        json(res, 400, { error: "empty prompt" });
        return;
      }
      // An independent read-only LLM call — touches no session state, so it's
      // allowed even while a run is in flight.
      try {
        const result = await ctx.session.enhancePrompt(text);
        json(res, 200, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log("ERROR", "app-sidecar", "enhance failed", { message });
        json(res, 500, { error: message });
      }
    });
    return true;
  }

  return false;
}
