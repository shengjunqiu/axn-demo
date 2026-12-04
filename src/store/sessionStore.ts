import { create } from 'zustand';
import { resourceAllowed, resolveFact } from '@/services/factLookup';
import { vueDemoResourceById } from '@/seed/vueDemoResources';
import { teamById } from '@/seed/scenario';
import { invalidateAllRuns, isActiveRun } from '@/services/taskRuns';
import { normalizeCompletedAction } from '@/services/agentFlow';
import type {
  AgentTask,
  AttachmentWorkflow,
  ChatMessage,
  PendingClarification,
  Proposal,
  Session,
  SessionMaterial,
  TaskEvent,
  TaskStatus,
} from '@/domain/types';
import type { WarningPushKind, WarningPushState } from '@/services/warningPush';
import { DEFAULT_EVENT_ID, DEFAULT_SESSION_ID, factById, incidentById } from '@/seed/scenario';
import { seedMockTrajectory } from '@/seed/mockTrajectory';
import { useDemoStore } from './demoStore.js';
import { useDocumentStore } from './documentStore.js';
import { clearPersist, loadPersist, schedulePersist } from './persistence.js';

let seqCounter = 100;
function nextSeq(): number {
  seqCounter += 1;
  return seqCounter;
}

let msgCounter = 0;
let taskCounter = 0;
export function newMessageId(): string {
  msgCounter += 1;
  return `msg-${Date.now().toString(36)}-${msgCounter}`;
}
export function newTaskId(): string {
  taskCounter += 1;
  return `task-${Date.now().toString(36)}-${taskCounter}`;
}

/** 可持久化切片。 */
interface SessionPersist {
  sessions: Record<string, Session>;
  currentSessionId: string;
  tasks: Record<string, AgentTask>;
  proposals: Record<string, ProposalRecord>;
  sessionByEvent: Record<string, string>;
  sessionByConversation: Record<string, string>;
}

function isDemoConversation(conversationId: string): boolean {
  return conversationId.startsWith('conv-seed-');
}

/**
 * 刷新恢复（AC-025）：运行中/排队/重试中的任务在刷新后不可能继续执行，
 * 统一降级为可重试的失败态（不永远执行中），并在会话内插入系统提示。
 */
function rehydrate(): SessionPersist {
  const raw = loadPersist<SessionPersist>('session');
  if (!raw || !raw.sessions) {
    return {
      sessions: { [DEFAULT_SESSION_ID]: emptySession(DEFAULT_SESSION_ID, DEFAULT_EVENT_ID) },
      currentSessionId: DEFAULT_SESSION_ID,
      tasks: {},
      proposals: {},
      sessionByEvent: { [DEFAULT_EVENT_ID]: DEFAULT_SESSION_ID },
      sessionByConversation: SEED_SESSION_BY_CONVERSATION,
    };
  }
  const sessionByConversation = raw.sessionByConversation ?? SEED_SESSION_BY_CONVERSATION;
  const demoSessionIds = new Set(Object.entries(sessionByConversation)
    .filter(([conversationId]) => isDemoConversation(conversationId))
    .map(([, sessionId]) => sessionId));

  for (const session of Object.values(raw.sessions)) {
    // 旧版曾给每个空会话写入样例。只清理由样例生成器创建的消息和任务。
    if (!demoSessionIds.has(session.sessionId)) {
      session.messages = session.messages.filter(message => !message.messageId.startsWith(`${session.sessionId}-mock-m`));
    }
    // waiting_upload 也算「等用户动手」的可持续状态：刷新后上传门还在，用户回来还能接着传件。
    session.messages = session.messages.map(message => message.documentWorkflow && !['completed', 'interrupted', 'waiting_input', 'waiting_upload'].includes(message.documentWorkflow.stage)
      ? { ...message, documentWorkflow: { ...message.documentWorkflow, stage: 'interrupted' } }
      : message);
  }
  const tasks: Record<string, AgentTask> = {};
  const interruptedBySession = new Map<string, number>();
  for (const [taskId, task] of Object.entries(raw.tasks ?? {})) {
    if (task.intent === 'mock-trajectory' && !demoSessionIds.has(task.sessionId)) continue;
    const st = task.status as string;
    if (st === 'running' || st === 'queued' || st === 'retrying') {
      tasks[taskId] = {
        ...task,
        status: 'failed',
        error: {
          errorCode: 'TASK_INTERRUPTED',
          message: '页面刷新导致任务中断',
          hint: '任务未完成，可点击重试重新执行（模拟环境）。',
        },
        steps: task.steps.map((st) => (st.status === 'running' ? { ...st, status: 'failed' as const } : st)),
      };
      interruptedBySession.set(task.sessionId, (interruptedBySession.get(task.sessionId) ?? 0) + 1);
    } else {
      tasks[taskId] = task;
    }
  }
  const sessions: Record<string, Session> = {};
  for (const [sessionId, session] of Object.entries(raw.sessions)) {
    if (!session.materials) session.materials = [];
    const n = interruptedBySession.get(sessionId) ?? 0;
    sessions[sessionId] =
      n > 0
        ? {
            ...session,
            resourceSortBy: session.resourceSortBy ?? null,
            messages: [
              ...session.messages,
              {
                messageId: newMessageId(),
                sessionId,
                role: 'system' as const,
                kind: 'system' as const,
                text: `页面已刷新：${n} 个进行中的任务已中断，可在任务卡中重试。`,
                taskId: null,
                createdAt: new Date().toISOString(),
                performedAt: new Date().toISOString(),
              },
            ],
          }
        : { ...session, resourceSortBy: session.resourceSortBy ?? null };
  }
  return {
    sessions,
    currentSessionId: raw.currentSessionId ?? DEFAULT_SESSION_ID,
    tasks,
    proposals: raw.proposals ?? {},
    sessionByEvent: raw.sessionByEvent ?? { [DEFAULT_EVENT_ID]: DEFAULT_SESSION_ID },
    sessionByConversation,
  };
}

/** 会话→session 映射种子：消息按会话隔离（关联灾情不共享历史消息）；主种子会话继承模拟消息。 */
const SEED_SESSION_BY_CONVERSATION: Record<string, string> = {
  'conv-seed-nandi': DEFAULT_SESSION_ID,
};

const sessionPersisted = rehydrate();

/** 种子直查事件标题（不经任何 store，模块初始化安全）。 */
function seedEventTitle(eventId: string): string {
  if (eventId.startsWith('evt-blank-')) return '空白对话（未关联事件）';
  const titleFactId = incidentById.get(eventId)?.factRefs.title;
  if (!titleFactId) return eventId;
  const fact = factById.get(titleFactId);
  return fact?.value != null ? String(fact.value) : eventId;
}

function emptySession(sessionId: string, eventId: string): Session {
  return {
    sessionId,
    eventId,
    // 会话标题跟随事件名。注意：此处必须走种子直查（factById），
    // 不能调用 factLookup.eventDisplayName —— 模块初始化阶段 resolveFact
    // 会触及 demoStore（循环引用，生产包 TDZ 崩溃：Cannot access before initialization）。
    title: seedEventTitle(eventId),
    messages: [],
    lastResourceResultIds: [],
    resourceSortBy: null,
    candidateResourceIds: [],
    selectedProposalId: null,
    selectedProposalVersion: null,
    pendingClarification: null,
    activeDocumentId: null,
    eventStageOverride: null,
    completedFlowActions: [],
    handoffBundle: null,
    materials: [],
    warningPushByKind: {},
    planRevisionHints: null,
    createdAt: new Date().toISOString(),
  };
}

export interface ProposalRecord extends Proposal {
  /** 采纳状态：候选建议 → 用户点击后置为 selected */
  selectedAt: string | null;
}

interface SessionState {
  sessions: Record<string, Session>;
  currentSessionId: string;
  tasks: Record<string, AgentTask>;
  proposals: Record<string, ProposalRecord>;
  /** 当前事件的主会话 id（每事件一个会话） */
  sessionByEvent: Record<string, string>;
  /** 会话→session 映射（消息按会话隔离） */
  sessionByConversation: Record<string, string>;
  getCurrentSession: () => Session;
  ensureSessionForEvent: (eventId: string) => string;
  /** 会话专属 session：消息按会话隔离；eventId 仅作为业务上下文（任务/来源解析）记录 */
  ensureSessionForConversation: (conversationId: string, eventId: string) => string;
  /** 首次打开预置演示会话时，填入示例对话和执行日志。 */
  seedDemoTrajectory: (conversationId: string, sessionId: string) => void;
  switchSession: (sessionId: string) => void;
  appendMessage: (sessionId: string, msg: Omit<ChatMessage, 'messageId' | 'createdAt' | 'performedAt'>) => ChatMessage;
  updateDocumentWorkflow: (sessionId: string, messageId: string, workflow: NonNullable<ChatMessage['documentWorkflow']>) => void;
  updateAttachmentWorkflow: (sessionId: string, messageId: string, workflow: AttachmentWorkflow) => void;
  addSessionMaterials: (sessionId: string, materials: SessionMaterial[]) => void;
  toggleSessionMaterial: (sessionId: string, materialId: string, selected: boolean) => void;
  removeSessionMaterial: (sessionId: string, materialId: string) => void;
  createTask: (input: { sessionId: string; eventId: string; userMessageId: string; intent: string; displayTitle: string; attempt: number }) => AgentTask;
  applyTaskEvent: (taskId: string, ev: TaskEvent, attemptId: string) => void;
  beginAttempt: (taskId: string) => AgentTask | undefined;
  setTaskStatus: (taskId: string, status: TaskStatus) => void;
  getTask: (taskId: string) => AgentTask | undefined;
  setLastResourceResult: (sessionId: string, resourceIds: string[], sortedBy: 'eta' | 'distance' | null) => void;
  toggleCandidate: (sessionId: string, resourceId: string) => void;
  addCandidates: (sessionId: string, resourceIds: string[]) => void;
  removeCandidate: (sessionId: string, resourceId: string) => void;
  setPendingClarification: (sessionId: string, c: PendingClarification | null) => void;
  addProposal: (p: Proposal) => void;
  selectProposal: (sessionId: string, proposalId: string | null) => void;
  getProposal: (proposalId: string) => ProposalRecord | undefined;
  setActiveDocument: (sessionId: string, documentId: string | null) => void;
  /** 任务/文书成功后推进三场景演示阶段并写入交接包 */
  recordFlowProgress: (sessionId: string, completedAction: string) => void;
  /** 写入预警推送 / 资源预警通知会话态（关闭工作区后仍保留） */
  setWarningPush: (sessionId: string, kind: WarningPushKind, state: WarningPushState) => void;
  /** 写入预案编修依据摘要（供方案修订对比预填） */
  setPlanRevisionHints: (sessionId: string, hints: string | null) => void;
  clearSessionRuntime: (sessionId: string) => void;
  resetAll: () => void;
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  sessions: sessionPersisted.sessions,
  currentSessionId: sessionPersisted.currentSessionId,
  tasks: sessionPersisted.tasks,
  proposals: sessionPersisted.proposals,
  sessionByEvent: sessionPersisted.sessionByEvent,
  sessionByConversation: sessionPersisted.sessionByConversation,

  getCurrentSession: () => {
    const { sessions, currentSessionId } = get();
    return sessions[currentSessionId];
  },

  ensureSessionForEvent: (eventId) => {
    const state = get();
    if (state.sessions[state.currentSessionId]?.eventId !== eventId) invalidateAllRuns();
    const existing = state.sessionByEvent[eventId];
    if (existing && state.sessions[existing]?.eventId === eventId) {
      if (state.currentSessionId !== existing) set({ currentSessionId: existing });
      return existing;
    }
    const sessionId = `session-${eventId}-${Date.now().toString(36)}`;
    const session = emptySession(sessionId, eventId);
    set((s) => ({
      sessions: { ...s.sessions, [sessionId]: session },
      sessionByEvent: { ...s.sessionByEvent, [eventId]: sessionId },
      currentSessionId: sessionId,
    }));
    return sessionId;
  },

  ensureSessionForConversation: (conversationId, eventId) => {
    const state = get();
    const existing = state.sessionByConversation[conversationId];
    if (existing && state.sessions[existing]?.eventId === eventId) {
      if (state.currentSessionId !== existing) {
        invalidateAllRuns();
        set({ currentSessionId: existing });
      }
      get().seedDemoTrajectory(conversationId, existing);
      return existing;
    }
    // 关联事件只更新当前对话的业务上下文；session 身份和聊天记录始终保留。
    if (existing && state.sessions[existing]) {
      invalidateAllRuns();
      set(s => ({
        sessions: { ...s.sessions, [existing]: {
          ...s.sessions[existing], eventId, title: seedEventTitle(eventId),
          // 查询与待补录内容属于原事件，后续任务应重新按新事件获取。
          lastResourceResultIds: [], resourceSortBy: null, candidateResourceIds: [],
          selectedProposalId: null, selectedProposalVersion: null, pendingClarification: null,
        } },
        currentSessionId: existing,
      }));
      get().seedDemoTrajectory(conversationId, existing);
      return existing;
    }
    invalidateAllRuns();
    const legacyId = [`session-conv-${conversationId}`, SEED_SESSION_BY_CONVERSATION[conversationId]]
      .find(id => id && state.sessions[id]?.eventId === eventId);
    const sessionId = legacyId ?? `session-conv-${conversationId}-${eventId}`;
    const session = state.sessions[sessionId] ?? emptySession(sessionId, eventId);
    set((s) => ({
      sessions: { ...s.sessions, [sessionId]: session },
      sessionByConversation: { ...s.sessionByConversation, [conversationId]: sessionId },
      currentSessionId: sessionId,
    }));
    get().seedDemoTrajectory(conversationId, sessionId);
    return sessionId;
  },

  seedDemoTrajectory: (conversationId, sessionId) => {
    if (!isDemoConversation(conversationId)) return;
    const session = get().sessions[sessionId];
    if (!session || session.messages.length > 0) return;
    const seeded = seedMockTrajectory(session.sessionId, session.eventId);
    set((s) => ({
      sessions: { ...s.sessions, [sessionId]: { ...s.sessions[sessionId], messages: seeded.messages } },
      tasks: { ...s.tasks, ...Object.fromEntries(seeded.tasks.map((task) => [task.taskId, task])) },
    }));
  },

  switchSession: (sessionId) => {
    if (sessionId !== get().currentSessionId) invalidateAllRuns();
    set({ currentSessionId: sessionId });
  },

  appendMessage: (sessionId, partial) => {
    const msg: ChatMessage = {
      ...partial,
      messageId: newMessageId(),
      createdAt: new Date().toISOString(),
      performedAt: new Date().toISOString(),
    };
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: { ...session, messages: [...session.messages, msg] },
        },
      };
    });
    return msg;
  },

  updateDocumentWorkflow: (sessionId, messageId, workflow) => set(state => {
    const session = state.sessions[sessionId];
    if (!session) return state;
    return { sessions: { ...state.sessions, [sessionId]: {
      ...session, messages: session.messages.map(message => message.messageId === messageId ? { ...message, documentWorkflow: workflow } : message),
    } } };
  }),

  updateAttachmentWorkflow: (sessionId, messageId, workflow) => set(state => {
    const session = state.sessions[sessionId];
    if (!session) return state;
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...session,
          messages: session.messages.map(message =>
            message.messageId === messageId ? { ...message, workflow } : message,
          ),
        },
      },
    };
  }),

  addSessionMaterials: (sessionId, materials) => set(state => {
    const session = state.sessions[sessionId];
    if (!session || !materials.length) return state;
    const existing = session.materials ?? [];
    const seen = new Set(existing.map(m => m.id));
    const next = [...existing];
    for (const item of materials) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      next.push(item);
    }
    return { sessions: { ...state.sessions, [sessionId]: { ...session, materials: next } } };
  }),

  toggleSessionMaterial: (sessionId, materialId, selected) => set(state => {
    const session = state.sessions[sessionId];
    if (!session?.materials) return state;
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...session,
          materials: session.materials.map(m => (m.id === materialId ? { ...m, selected } : m)),
        },
      },
    };
  }),

  removeSessionMaterial: (sessionId, materialId) => set(state => {
    const session = state.sessions[sessionId];
    if (!session?.materials) return state;
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...session,
          materials: session.materials.filter(m => m.id !== materialId || m.kind !== '本次补充'),
        },
      },
    };
  }),

  createTask: ({ sessionId, eventId, userMessageId, intent, displayTitle, attempt }) => {
    const task: AgentTask = {
      taskId: newTaskId(),
      sessionId,
      eventId,
      userMessageId,
      attemptId: crypto.randomUUID(),
      attempt,
      status: 'queued',
      intent,
      displayTitle,
      steps: [],
      artifacts: [],
      textAnswer: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      demoElapsedMs: null,
      seq: nextSeq(),
    };
    set((s) => ({ tasks: { ...s.tasks, [task.taskId]: task } }));
    return task;
  },

  beginAttempt: (taskId) => {
    const task = get().tasks[taskId];
    if (!task || ['running', 'queued', 'succeeded'].includes(task.status)) return undefined;
    const next: AgentTask = { ...task, attempt: task.attempt + 1, attemptId: crypto.randomUUID(),
      status: 'queued', error: null, textAnswer: null, steps: [], artifacts: [],
      finishedAt: null, startedAt: new Date().toISOString() };
    set((s) => ({ tasks: { ...s.tasks, [taskId]: next } }));
    return next;
  },

  applyTaskEvent: (taskId, ev, attemptId) => {
    set((s) => {
      const task = s.tasks[taskId];
      if (!task || ['cancelled', 'failed', 'succeeded'].includes(task.status)) return s;
      if (!attemptId || task.attemptId !== attemptId || !isActiveRun(taskId, attemptId)) return s;
      const next: AgentTask = { ...task };
      // 会话写入必须换成新对象并随 partial 一起返回：原地改 map 不会改变 s.sessions 的引用，
      // 只订阅 s.sessions 的订阅者（如 WorkspaceSync）就看不到这条消息。
      let sessions = s.sessions;
      switch (ev.type) {
        case 'step_started':
          next.steps = [
            ...task.steps,
            {
              stepId: ev.stepId,
              name: ev.name,
              inputSummary: ev.inputSummary ?? null,
              status: 'running',
              outputSummary: null,
              sourceRefs: [],
              elapsedMs: null,
              errorCode: null,
            },
          ];
          if (task.status === 'queued') next.status = 'running';
          break;
        case 'step_completed': {
          next.steps = task.steps.map((st) =>
            st.stepId === ev.stepId
              ? {
                  ...st,
                  status: 'completed',
                  outputSummary: ev.outputSummary ?? st.outputSummary,
                  sourceRefs: ev.sourceRefs ?? st.sourceRefs,
                  elapsedMs: st.elapsedMs ?? null,
                }
              : st,
          );
          if (ev.artifact) {
            next.artifacts = [
              ...task.artifacts,
              { artifactId: `${taskId}-art-${task.artifacts.length + 1}`, payload: ev.artifact.payload },
            ];
          }
          break;
        }
        case 'step_failed':
          next.steps = task.steps.map((st) =>
            st.stepId === ev.stepId
              ? { ...st, status: 'failed', errorCode: ev.errorCode, outputSummary: ev.message }
              : st,
          );
          break;
        case 'agent_summon': {
          // 召唤其他智能体：作为独立聊天消息插入（不改变任务状态，仅过程展示）
          const session = s.sessions[task.sessionId];
          if (session) {
            const summonMsg: ChatMessage = {
              messageId: newMessageId(),
              sessionId: task.sessionId,
              role: 'assistant',
              kind: 'agent',
              text: ev.action,
              taskId,
              agentId: ev.agentId,
              agentName: ev.agentName,
              agentRole: ev.agentRole,
              createdAt: new Date().toISOString(),
              performedAt: new Date().toISOString(),
            };
            sessions = { ...sessions, [task.sessionId]: { ...session, messages: [...session.messages, summonMsg] } };
          }
          break;
        }
        case 'text_delta':
          next.textAnswer = (task.textAnswer ?? '') + ev.text;
          break;
        case 'artifact':
          next.artifacts = [
            ...task.artifacts,
            { artifactId: `${taskId}-art-${task.artifacts.length + 1}`, payload: ev.artifact.payload },
          ];
          break;
        case 'clarification_required':
          next.status = 'waiting_input';
          {
            const session = s.sessions[task.sessionId];
            if (session) {
              sessions = {
                ...sessions,
                [task.sessionId]: { ...session, pendingClarification: { ...ev.clarification, taskId } },
              };
            }
          }
          break;
        case 'failed':
          next.status = 'failed';
          next.steps = task.steps.map(st => st.status === 'running' ? { ...st, status: 'failed' } : st);
          next.error = { errorCode: ev.errorCode, message: ev.message, hint: ev.hint };
          next.finishedAt = new Date().toISOString();
          break;
        case 'completed':
          if (task.status !== 'waiting_input' && task.status !== 'cancelled') {
            next.status = ev.status ?? 'succeeded';
          }
          next.error = null;
          next.finishedAt = new Date().toISOString();
          break;
        default:
          break;
      }
      return { tasks: { ...s.tasks, [taskId]: next }, sessions };
    });
    // 成功完成后推进三场景演示阶段（在 set 外调用，避免嵌套 set 竞态）
    const after = get().tasks[taskId];
    if (ev.type === 'completed' && after && (after.status === 'succeeded' || after.status === 'partial')) {
      get().recordFlowProgress(after.sessionId, after.displayTitle);
    }
  },

  setTaskStatus: (taskId, status) => {
    set((s) => {
      const task = s.tasks[taskId];
      if (!task) return s;
      let steps = task.steps;
      if (status === 'cancelled') {
        steps = task.steps.map(st => st.status === 'running' ? { ...st, status: 'cancelled' as const } : st);
      }
      const finishedAt = status === 'cancelled' ? new Date().toISOString() : task.finishedAt;
      return {
        tasks: {
          ...s.tasks,
          [taskId]: { ...task, status, steps, finishedAt },
        },
      };
    });
  },

  getTask: (taskId) => get().tasks[taskId],

  setLastResourceResult: (sessionId, resourceIds, sortedBy) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: { ...session, lastResourceResultIds: [...resourceIds], resourceSortBy: sortedBy },
        },
      };
    });
  },

  toggleCandidate: (sessionId, resourceId) => {
    if (get().sessions[sessionId]?.candidateResourceIds.includes(resourceId)) get().removeCandidate(sessionId, resourceId);
    else get().addCandidates(sessionId, [resourceId]);
  },

  addCandidates: (sessionId, resourceIds) => {
    const before = get().sessions[sessionId]?.candidateResourceIds;
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      const merged = [...session.candidateResourceIds];
      for (const id of resourceIds) {
        if (merged.includes(id)) continue;
        const team = teamById.get(id);
        if (team && resourceAllowed(id, session.eventId)
          && resolveFact(team.factRefs.status, { kind: 'event', eventId: session.eventId })?.value === 'available') {
          merged.push(id);
          continue;
        }
        // 建设场景演示叠加资源：仅允许标记为 selectable 的项进入候选（仍 ≠ 已调派）。
        const demo = vueDemoResourceById.get(id);
        if (demo && demo.eventId === session.eventId && demo.selectable) merged.push(id);
      }
      if (merged.length === session.candidateResourceIds.length) return s;
      return { sessions: { ...s.sessions, [sessionId]: { ...session, candidateResourceIds: merged, selectedProposalId: null, selectedProposalVersion: null } } };
    });
    const after = get().sessions[sessionId];
    if (after && before !== after.candidateResourceIds) useDemoStore.getState().touchContext('event', after.eventId);
  },

  removeCandidate: (sessionId, resourceId) => {
    const before = get().sessions[sessionId]?.candidateResourceIds;
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session || !session.candidateResourceIds.includes(resourceId)) return s;
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            candidateResourceIds: session.candidateResourceIds.filter((id) => id !== resourceId),
            selectedProposalId: null, selectedProposalVersion: null,
          },
        },
      };
    });
    const after = get().sessions[sessionId];
    if (after && before !== after.candidateResourceIds) useDemoStore.getState().touchContext('event', after.eventId);
  },

  setPendingClarification: (sessionId, c) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return { sessions: { ...s.sessions, [sessionId]: { ...session, pendingClarification: c } } };
    });
  },

  addProposal: (p) => {
    set((s) => ({ proposals: { ...s.proposals, [p.proposalId]: { ...p, selectedAt: null } } }));
  },

  selectProposal: (sessionId, proposalId) => {
    const before = get().sessions[sessionId]?.selectedProposalId;
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session || session.selectedProposalId === proposalId) return s;
      if (proposalId) {
        const proposal = s.proposals[proposalId];
        if (!proposal || proposal.eventId !== session.eventId ||
          [...proposal.candidateIds].sort((a, b) => a.localeCompare(b)).join('|') !== [...session.candidateResourceIds].sort((a, b) => a.localeCompare(b)).join('|')) return s;
      }
      const prev = session.selectedProposalId;
      if (prev && s.proposals[prev]) {
        s.proposals = {
          ...s.proposals,
          [prev]: { ...s.proposals[prev], selectedAt: null },
        };
      }
      if (proposalId && s.proposals[proposalId]) {
        s.proposals = {
          ...s.proposals,
          [proposalId]: { ...s.proposals[proposalId], selectedAt: new Date().toISOString() },
        };
      }
      return {
        proposals: s.proposals,
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            selectedProposalId: proposalId,
            selectedProposalVersion: proposalId ? (s.proposals[proposalId]?.version ?? null) : null,
          },
        },
      };
    });
    const after = get().sessions[sessionId];
    if (after && before !== after.selectedProposalId) useDemoStore.getState().touchContext('event', after.eventId);
  },

  getProposal: (proposalId) => get().proposals[proposalId],

  setActiveDocument: (sessionId, documentId) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return { sessions: { ...s.sessions, [sessionId]: { ...session, activeDocumentId: documentId } } };
    });
  },

  recordFlowProgress: (sessionId, completedAction) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session || !incidentById.get(session.eventId)) return s;
      const key = normalizeCompletedAction(completedAction);
      if (!key) return s;
      const completed = [...(session.completedFlowActions ?? [])];
      if (!completed.includes(key)) completed.push(key);
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            completedFlowActions: completed,
            // 功能完成记录不改变事件的业务阶段。
          },
        },
      };
    });
  },

  setWarningPush: (sessionId, kind, state) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            warningPushByKind: {
              ...(session.warningPushByKind ?? {}),
              [kind]: { ...state, kind, updatedAt: new Date().toISOString() },
            },
          },
        },
      };
    });
  },

  setPlanRevisionHints: (sessionId, hints) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: { ...session, planRevisionHints: hints },
        },
      };
    });
  },

  clearSessionRuntime: (sessionId) => {
    set((s) => {
      const session = s.sessions[sessionId];
      if (!session) return s;
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            messages: [],
            lastResourceResultIds: [],
            resourceSortBy: null,
            candidateResourceIds: [],
            selectedProposalId: null,
            selectedProposalVersion: null,
            pendingClarification: null,
            activeDocumentId: null,
            eventStageOverride: null,
            completedFlowActions: [],
            handoffBundle: null,
            warningPushByKind: {},
            planRevisionHints: null,
          },
        },
      };
    });
  },

  resetAll: () => {
    invalidateAllRuns();
    clearPersist('session');
    set({
      sessions: { [DEFAULT_SESSION_ID]: emptySession(DEFAULT_SESSION_ID, DEFAULT_EVENT_ID) },
      currentSessionId: DEFAULT_SESSION_ID,
      tasks: {},
      proposals: {},
      sessionByEvent: { [DEFAULT_EVENT_ID]: DEFAULT_SESSION_ID },
      sessionByConversation: SEED_SESSION_BY_CONVERSATION,
    });
    // 审查 M-10：重置必须连文书/审计/版本一并清空（FR-016）。
    useDocumentStore.getState().resetAll();
    useDemoStore.getState().reset();
  },
}));

// 状态变化即持久化（AC-025）
useSessionStore.subscribe((state) => {
  schedulePersist('session', {
    sessions: state.sessions,
    currentSessionId: state.currentSessionId,
    tasks: state.tasks,
    proposals: state.proposals,
    sessionByEvent: state.sessionByEvent,
    sessionByConversation: state.sessionByConversation,
  } satisfies SessionPersist);
});
