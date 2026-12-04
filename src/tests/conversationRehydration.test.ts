import { expect, it, vi } from 'vitest';
import type { ChatMessage, Conversation } from '@/domain/types';
import { seedMockTrajectory } from '@/seed/mockTrajectory';

it('刷新后恢复历史会话的原始灾情', async () => {
  const key = 'anneng-demo:v1:conversation';
  const previous = localStorage.getItem(key);
  const conversation: Conversation = {
    id: 'historical-conversation',
    title: '南堤历史对话',
    eventId: 'evt-demo-001',
    type: 'emergency',
    status: 'active',
    createdAt: '2026-09-28T10:24:00+08:00',
    updatedAt: '2026-09-28T10:24:00+08:00',
  };
  try {
    localStorage.setItem(key, JSON.stringify({
      __schema: 2,
      data: { conversations: { [conversation.id]: conversation }, activeConversationId: conversation.id, settings: {} },
    }));
    vi.resetModules();
    const { useConversationStore } = await import('@/store/conversationStore');
    expect(useConversationStore.getState().activeConversationId).toBe(conversation.id);
    expect(useConversationStore.getState().conversations[conversation.id]).toEqual(conversation);
  } finally {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it('恢复旧存档时只从用户会话移除自动填入的演示记录', async () => {
  const key = 'anneng-demo:v1:session';
  const previous = localStorage.getItem(key);
  const sessionId = 'session-user-created';
  const eventId = 'evt-blank-user-created';
  const demoSessionId = 'session-demo';
  const userMessage: ChatMessage = {
    messageId: 'msg-user-content',
    sessionId,
    role: 'user',
    kind: 'text',
    text: '我发出的消息',
    taskId: null,
    createdAt: '2026-12-04T10:00:00+08:00',
    performedAt: '2026-12-04T10:00:00+08:00',
  };
  const copied = seedMockTrajectory(sessionId, eventId);
  const demo = seedMockTrajectory(demoSessionId, 'evt-demo-001');
  try {
    localStorage.setItem(key, JSON.stringify({
      __schema: 2,
      data: {
        sessions: {
          [sessionId]: { sessionId, eventId, messages: [...copied.messages, userMessage] },
          [demoSessionId]: { sessionId: demoSessionId, eventId: 'evt-demo-001', messages: demo.messages },
        },
        currentSessionId: sessionId,
        tasks: Object.fromEntries([...copied.tasks, ...demo.tasks].map(task => [task.taskId, task])),
        sessionByConversation: { 'conv-user-created': sessionId, 'conv-seed-nandi': demoSessionId },
      },
    }));
    vi.resetModules();
    const { useSessionStore } = await import('@/store/sessionStore');
    const state = useSessionStore.getState();
    expect(state.sessions[sessionId].messages).toEqual([userMessage]);
    expect(state.sessions[demoSessionId].messages).toEqual(demo.messages);
    expect(Object.values(state.tasks)).toEqual(demo.tasks);
  } finally {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});
