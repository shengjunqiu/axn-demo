import { expect, it, vi } from 'vitest';
import type { Conversation } from '@/domain/types';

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
